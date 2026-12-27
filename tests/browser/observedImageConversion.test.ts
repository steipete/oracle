import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { waitForAttachmentCompletion } from "../../src/browser/actions/attachments.js";
import {
  buildImageConversionSnapshotExpression,
  buildMarkImageConversionAssignmentExpression,
  singleOptimizableImage,
  buildIncompleteOrdinaryReceiptGuardExpression,
  captureImageConversionBaseline,
  ImageConversionTracker,
  type ImageConversionSnapshot,
} from "../../src/browser/actions/observedImageConversion.js";
import { buildAttachmentReadyExpressionForTest } from "../../src/browser/actions/promptComposer.js";
import type { ChromeClient } from "../../src/browser/types.js";
import { FakeDocument, FakeElement, FakeInputElement } from "./domFixture.js";

afterEach(() => vi.useRealTimers());

function observation(
  names: string[],
  uploading: boolean,
  composerId = "one-composer",
  state = "ready",
) {
  return {
    state,
    uploading,
    filesAttached: names.length > 0,
    attachedNames: names.map((name) => `remove ${name}`),
    confirmedNames: [],
    inputNames: [],
    fileCount: 0,
    imageConversion: {
      composerId,
      controlId: names.length === 1 ? "source-control" : undefined,
      visibleRemovalNames: names,
      state,
      uploading,
    },
  };
}

type Observation = ReturnType<typeof observation>;

test.each([
  ["reference.jpg", "reference(1).webp"],
  ["reference.png", "reference.webp"],
  ["a+[x].jpeg", "a+[x](4).webp"],
  ["ref(1).jpg", "ref(1)(2).webp"],
])("recognizes only actually observed image optimization %s → %s", async (original, converted) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const first = observation([original], true);
  const final = observation([converted], false);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: Date.now() < 500 ? first : final },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(runtime, 5_000, [original], undefined, "one-composer");
  const assertion = expect(result).resolves.toEqual({
    originalName: original,
    displayedName: converted,
    receipt: { composerId: "one-composer", controlId: "source-control" },
  });
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test.each([
  ["reference.jpg", "reference(1).jpg"],
  ["reference.png", "reference (2-3).png"],
  ["a+[x].jpeg", "a+[x](4).jpeg"],
  ["ref(1).jpg", "ref(1)(2).jpg"],
])("preserves ordinary same-extension collision rename %s → %s", async (original, renamed) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value: Date.now() < 500 ? observation([original], true) : observation([renamed], false),
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(runtime, 5_000, [original], undefined, "one-composer");
  // Undefined means the established ordinary readiness matcher completed;
  // a same-extension collision does not need a WebP receipt.
  const assertion = expect(result).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test.each([
  ["no observed original", [observation(["reference(1).webp"], false)]],
  [
    "another stem",
    [observation(["reference.jpg"], true), observation(["reference-copy(1).webp"], false)],
  ],
  [
    "non-image extension",
    [observation(["reference.jpg"], true), observation(["reference(1).pdf"], false)],
  ],
  [
    "ambiguous multiple cards",
    [observation(["reference.jpg"], true), observation(["reference(1).webp", "other.jpg"], false)],
  ],
  [
    "gap in the observed attachment",
    [
      observation(["reference.jpg"], true),
      observation([], true),
      observation(["reference.webp"], false),
    ],
  ],
  [
    "re-armed replacement after a continuity gap",
    [
      observation(["reference.jpg"], true),
      observation([], true),
      observation(["reference.jpg"], true),
      observation(["reference.webp"], false),
    ],
  ],
  [
    "re-armed replacement after multiple controls",
    [
      observation(["reference.jpg"], true),
      observation(["reference.jpg", "other.jpg"], true),
      observation(["reference.jpg"], true),
      observation(["reference.webp"], false),
    ],
  ],
  [
    "re-armed source after optimized preview was replaced",
    [
      observation(["reference.jpg"], true),
      observation(["reference.webp"], true),
      observation(["reference.jpg"], true),
      observation(["reference.webp"], false),
    ],
  ],
  [
    "wrong same-extension stem",
    [observation(["reference.jpg"], true), observation(["reference-copy.jpg"], false)],
  ],
  [
    "different composer",
    [
      observation(["reference.jpg"], true),
      observation(["reference.webp"], false, "another-composer"),
    ],
  ],
  [
    "still processing",
    [observation(["reference.jpg"], true), observation(["reference.webp"], true)],
  ],
  [
    "disabled send",
    [
      observation(["reference.jpg"], true),
      observation(["reference.webp"], false, "one-composer", "disabled"),
    ],
  ],
] as [string, Observation[]][])("refuses %s", async (_case, states) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value: {
          ...states[Math.min(Math.floor(Date.now() / 500), states.length - 1)],
          inputNames: ["reference.jpg"],
        },
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test.each([
  [["reference(1).webp"], false, true, true],
  [["reference(1).webp", "other.jpg"], false, true, false],
  [["reference(2).webp"], false, true, false],
  [[], true, true, false],
  [["reference(1).webp"], false, false, false],
])(
  "last send guard requires the exact observed physical control (%j)",
  (names, inputOnly, sameControl, expected) => {
    const controls = names.map(
      (name) => new FakeElement("button", { "aria-label": `Remove ${name}` }),
    );
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      ...controls,
      ...(inputOnly ? [new FakeInputElement([{ name: "reference(1).webp" }])] : []),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const doc = new FakeDocument([composer]);
    const getComputedStyle = () => ({
      pointerEvents: "auto",
      display: "block",
      visibility: "visible",
    });
    const originalControl =
      sameControl && controls[0]
        ? controls[0]
        : new FakeElement("button", { "aria-label": "Remove reference(1).webp" });
    const renderer = {
      __oracleImageConversionObservation: {
        assigned: true,
        assignmentId: "fixture-assignment",
        token: "one-composer",
        composer,
        control: originalControl,
        invalidated: false,
        optimizedName: "reference(1).webp",
        sourceProcessingSeen: true,
        sourceAttributed: true,
        sourceNameSeen: true,
      },
      __oracleImageCompletionIdentities: {
        map: new WeakMap([[originalControl, "source-control"]]),
      },
    };
    const expr = buildAttachmentReadyExpressionForTest([
      {
        name: "reference(1).webp",
        verifiedVisibleName: true,
        receipt: { composerId: "one-composer", controlId: "source-control" },
      },
    ]);
    const actual = new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "window",
      "globalThis",
      `return ${expr};`,
    )(doc, FakeElement, FakeInputElement, { getComputedStyle }, renderer);
    expect(actual).toBe(expected);
  },
);

test("observes the single active composer removal control with real DOM expression", () => {
  const unrelated = new FakeElement("form", {}, [
    new FakeElement("button", { "aria-label": "Remove foreign.jpg" }),
    new FakeElement("button", { "data-testid": "send-button" }),
  ]);
  const removal = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
  const hidden = new FakeElement("button", {
    "aria-label": "Remove hidden.webp",
    "data-hidden": "true",
  });
  const send = new FakeElement("button", { "data-testid": "send-button" });
  const composer = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    removal,
    hidden,
    send,
  ]);
  const doc = new FakeDocument([unrelated, composer]);
  const getComputedStyle = (node: FakeElement) => ({
    pointerEvents: "auto",
    display: node.hasAttribute("data-hidden") ? "none" : "block",
    visibility: "visible",
  });
  const expression = buildImageConversionSnapshotExpression();
  const read = () =>
    new Function("document", "HTMLElement", "HTMLInputElement", "window", `return ${expression};`)(
      doc,
      FakeElement,
      FakeInputElement,
      { getComputedStyle },
    );
  const original = read();
  expect(original).toMatchObject({ visibleRemovalNames: ["reference.jpg"], state: "ready" });
  removal.setAttribute("aria-label", "Remove file 1: reference(1).webp");
  send.setAttribute("disabled", "");
  const final = read();
  expect(final).toMatchObject({
    composerId: original.composerId,
    visibleRemovalNames: ["reference(1).webp"],
    state: "disabled",
  });
});

test("does not attribute an unverified/stale composer to the current file assignment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value:
          Date.now() < 500
            ? observation(["reference.jpg"], true)
            : observation(["reference(1).webp"], false),
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "different-empty-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test.each([
  [[], false, "one-composer"],
  [["old.jpg"], false, undefined],
  [[], true, undefined],
])("before-upload baseline requires an empty idle composer (%j)", async (names, busy, expected) => {
  const runtime = {
    evaluate: vi.fn().mockResolvedValue({
      result: { value: observation(names, busy).imageConversion },
    }),
  } as unknown as ChromeClient["Runtime"];
  await expect(captureImageConversionBaseline(runtime, ["reference.jpg"])).resolves.toBe(expected);
});

test("does not infer a single-image conversion for a multi-attachment request", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value:
          Date.now() < 500
            ? observation(["reference.jpg", "notes.txt"], true)
            : observation(["reference.webp", "notes.txt"], false),
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg", "notes.txt"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test("a replacement after a visible gap cannot reuse the consumed FileList's baseline", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const states = [
    observation(["reference.jpg"], true),
    observation([], true),
    observation(["reference.jpg"], true),
    observation(["reference(1).webp"], false),
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    6_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(7_000);
  await assertion;
});

test("consumes original processing observation retained during the upload helper", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const first = observation(["reference.jpg"], true);
  const final = observation(["reference(1).webp"], false);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value: {
          ...final,
          imageConversion: {
            ...final.imageConversion,
            history: Date.now() === 0 ? [first.imageConversion] : [],
          },
        },
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).resolves.toEqual({
    originalName: "reference.jpg",
    displayedName: "reference(1).webp",
    receipt: { composerId: "one-composer", controlId: "source-control" },
  });
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test("a same-named converted control with another physical identity cannot be verified", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const original = observation(["reference.jpg"], true);
  const optimized = observation(["reference(1).webp"], false);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value:
          Date.now() < 500
            ? original
            : {
                ...optimized,
                imageConversion: { ...optimized.imageConversion, controlId: "replacement-control" },
              },
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test("a temporary missing Send does not invalidate the same continuously observed image", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const states = [
    observation(["reference.jpg"], true),
    observation(["reference.jpg"], true, "one-composer", "missing"),
    observation(["reference.webp"], false, "one-composer", "missing"),
    observation(["reference.webp"], false),
    observation(["reference.webp"], false, "one-composer", "missing"),
    observation(["reference.webp"], false),
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  let resolved = false;
  const result = waitForAttachmentCompletion(
    runtime,
    6_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  ).then((value) => {
    resolved = true;
    return value;
  });
  const assertion = expect(result).resolves.toEqual({
    originalName: "reference.jpg",
    displayedName: "reference.webp",
    receipt: { composerId: "one-composer", controlId: "source-control" },
  });
  await vi.advanceTimersByTimeAsync(4_000);
  // Ready at 1.5s, then missing at 2s, ready again at 2.5s: no receipt
  // until >1.5s has elapsed since the last recovery.
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(2_500);
  await assertion;
});

test("unconverted source completes normally after Send temporarily unmounts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const states = [
    observation(["reference.jpg"], true),
    observation(["reference.jpg"], true, "one-composer", "missing"),
    observation(["reference.jpg"], false),
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test("ordinary unchanged image remains valid when its upload progress restarts", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const states = [
    observation(["reference.png"], true),
    observation(["reference.png"], false),
    observation(["reference.png"], true),
    observation(["reference.png"], false),
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  let resolved = false;
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.png"],
    undefined,
    "one-composer",
  ).then((value) => {
    resolved = true;
    return value;
  });
  const assertion = expect(result).resolves.toBeUndefined();
  await vi.advanceTimersByTimeAsync(2_500);
  expect(resolved).toBe(false);
  await vi.advanceTimersByTimeAsync(3_500);
  await assertion;
});

test("multiple pre-source controls permanently invalidate the single-image assignment", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const ambiguous = observation(["reference.jpg", "reference.jpg"], true);
  const surviving = observation(["reference.jpg"], true);
  const converted = observation(["reference.webp"], false);
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: {
        value:
          Date.now() < 500
            ? ambiguous
            : Date.now() < 1000
              ? {
                  ...surviving,
                  imageConversion: {
                    ...surviving.imageConversion,
                    controlId: "unassigned-survivor",
                  },
                }
              : {
                  ...converted,
                  imageConversion: {
                    ...converted.imageConversion,
                    controlId: "unassigned-survivor",
                  },
                },
      },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test.each(["disabled", "ready"])(
  "same source idle with %s Send does not prematurely seal out conversion",
  async (send) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const states = [
      observation(["reference.jpg"], true),
      observation(["reference.jpg"], false, "one-composer", send),
      observation(["reference(1).webp"], false),
    ];
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).resolves.toEqual({
      originalName: "reference.jpg",
      displayedName: "reference(1).webp",
      receipt: { composerId: "one-composer", controlId: "source-control" },
    });
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test("binds the first idle original control before upload progress and invalidates its disappearance", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const original = observation(["reference.jpg"], false, "one-composer", "disabled");
  const gap = observation([], false, "one-composer", "disabled");
  const replacement = observation(["reference.jpg"], true);
  const converted = observation(["reference.webp"], false);
  const states = [
    original,
    gap,
    {
      ...replacement,
      imageConversion: { ...replacement.imageConversion, controlId: "replacement" },
    },
    { ...converted, imageConversion: { ...converted.imageConversion, controlId: "replacement" } },
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test("the same first idle control can later show progress and earn the conversion receipt", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const states = [
    observation(["reference.jpg"], false, "one-composer", "disabled"),
    observation(["reference.jpg"], true),
    observation(["reference.webp"], false),
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).resolves.toEqual({
    originalName: "reference.jpg",
    displayedName: "reference.webp",
    receipt: { composerId: "one-composer", controlId: "source-control" },
  });
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test("binding an idle source does not prove an observed optimization without source progress", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const states = [
    observation(["reference.jpg"], false, "one-composer", "disabled"),
    observation(["reference.webp"], false),
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

test.each([true, false])(
  "a generic preview cannot be replaced before the filename appears (attributed=%s)",
  async (attributed) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const generic = observation([""], true, "one-composer", "disabled");
    const gap = observation([], true);
    const named = observation(["reference.jpg"], true);
    const converted = observation(["reference.webp"], false);
    const states = [
      { ...generic, imageConversion: { ...generic.imageConversion, sourceAttributed: attributed } },
      gap,
      { ...named, imageConversion: { ...named.imageConversion, controlId: "replacement" } },
      { ...converted, imageConversion: { ...converted.imageConversion, controlId: "replacement" } },
    ];
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).rejects.toThrow(
      "Attachments did not finish uploading before timeout",
    );
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each([true, false])(
  "only a confirmed generic preview can acquire a conversion receipt after its same control reveals the filename (attributed=%s)",
  async (attributed) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const states = [
      observation([""], true, "one-composer", "disabled"),
      observation(["reference.jpg"], true),
      observation(["reference.webp"], false),
    ].map((sample) => ({
      ...sample,
      imageConversion: { ...sample.imageConversion, sourceAttributed: attributed },
    }));
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = attributed
      ? expect(result).resolves.toEqual({
          originalName: "reference.jpg",
          displayedName: "reference.webp",
          receipt: { composerId: "one-composer", controlId: "source-control" },
        })
      : expect(result).rejects.toThrow("Attachments did not finish uploading before timeout");
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test("a first attributed same-extension collision alias cannot be lost and replaced by the exact original name", async () => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  const initial = observation(["reference(1).jpg"], true);
  const gap = observation([], true);
  const named = observation(["reference.jpg"], true);
  const converted = observation(["reference.webp"], false);
  const states = [
    { ...initial, imageConversion: { ...initial.imageConversion, sourceAttributed: true } },
    gap,
    { ...named, imageConversion: { ...named.imageConversion, controlId: "replacement" } },
    { ...converted, imageConversion: { ...converted.imageConversion, controlId: "replacement" } },
  ];
  const runtime = {
    evaluate: vi.fn(async () => ({
      result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
    })),
  } as unknown as ChromeClient["Runtime"];
  const result = waitForAttachmentCompletion(
    runtime,
    5_000,
    ["reference.jpg"],
    undefined,
    "one-composer",
  );
  const assertion = expect(result).rejects.toThrow(
    "Attachments did not finish uploading before timeout",
  );
  await vi.advanceTimersByTimeAsync(6_000);
  await assertion;
});

// The first-control classification/continuity/progress matrix is explicit so a
// later matching label cannot accidentally broaden the assignment contract.
const firstControlCases = [
  { kind: "exact", labels: ["reference.jpg"], attributed: true, named: true },
  { kind: "strict alias", labels: ["reference (123-4).jpg"], attributed: true, named: true },
  { kind: "confirmed generic", labels: [""], attributed: true, named: false },
  { kind: "unconfirmed generic", labels: [""], attributed: false, named: false },
  { kind: "unexpected filename", labels: ["reference-copy.jpg"], attributed: true, named: false },
  { kind: "wrong extension", labels: ["reference(1).png"], attributed: true, named: false },
  { kind: "optimized only", labels: ["reference.webp"], attributed: true, named: false },
  {
    kind: "multiple",
    labels: ["reference.jpg", "reference(1).jpg"],
    attributed: true,
    named: false,
  },
];
const conversionMatrix = firstControlCases.flatMap((first) =>
  (["continuous", "replacement", "gap"] as const).flatMap((continuity) =>
    (["initial", "later", "none"] as const).map((progress) => ({ first, continuity, progress })),
  ),
);
for (const { first, continuity, progress } of conversionMatrix) {
  test(`first-control matrix: ${first.kind}, ${continuity}, ${progress} progress`, () => {
    const tracker = new ImageConversionTracker("reference.jpg", "assigned-composer");
    const originalId = "original-control";
    const nextId = continuity === "continuous" ? originalId : "replacement-control";
    const snapshot = (
      labels: string[],
      uploading: boolean,
      id?: string,
    ): ImageConversionSnapshot => ({
      composerId: "assigned-composer",
      controlId: labels.length === 1 ? id : undefined,
      visibleRemovalNames: labels,
      state: "ready",
      uploading,
      sourceAttributed: first.attributed,
    });
    tracker.observe(snapshot(first.labels, progress === "initial", originalId), 0);
    if (continuity === "gap") tracker.observe(snapshot([], false), 500);
    tracker.observe(snapshot(["reference.jpg"], progress === "later", nextId), 1000);
    const converted = snapshot(["reference.webp"], false, nextId);
    tracker.observe(converted, 1500);
    const result = tracker.observe(converted, 3501);
    const accepted =
      continuity === "continuous" &&
      ((first.named && progress !== "none") ||
        (first.kind === "confirmed generic" && progress === "later"));
    expect(Boolean(result.verified)).toBe(accepted);
    if (accepted) expect(result.verified?.receipt.controlId).toBe(originalId);
  });
}

test("unobserved source cannot issue a WebP receipt, while a delayed same-extension source can", () => {
  const blank: ImageConversionSnapshot = {
    composerId: "assigned-composer",
    visibleRemovalNames: [],
    state: "ready",
    uploading: false,
  };
  const webp: ImageConversionSnapshot = {
    ...blank,
    visibleRemovalNames: ["reference.webp"],
    controlId: "control",
  };
  const source: ImageConversionSnapshot = {
    ...blank,
    visibleRemovalNames: ["reference(1).jpg"],
    controlId: "control",
    uploading: true,
  };
  const unknown = new ImageConversionTracker("reference.jpg", "assigned-composer");
  unknown.observe(blank, 0);
  unknown.observe(webp, 500);
  expect(unknown.observe(webp, 2500).verified).toBeUndefined();
  const delayed = new ImageConversionTracker("reference.jpg", "assigned-composer");
  delayed.observe(blank, 0);
  delayed.observe(source, 500);
  delayed.observe(webp, 1000);
  expect(delayed.observe(webp, 3000).verified?.receipt.controlId).toBe("control");
});

test.each([
  "ref…jpg",
  "reference",
  "ref...jpg",
  "attachment reference.jpg",
  "file reference.jpg",
  "image 2 reference(1).jpg",
  "photo reference.jpg",
])(
  "valid ordinary per-file receipt permits the unchanged incomplete removal label %s",
  async (label) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: {
          value: {
            ...observation([label], Date.now() < 500),
            confirmedNames: ["reference.jpg"],
          },
        },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each([
  ["reference", false],
  ["reference", true],
  ["attachment reference.jpg", false],
  ["attachment reference.jpg", true],
] as const)(
  "incomplete or noun-prefixed label cannot complete on input-only or missing ordinary receipt (%s, %s)",
  async (label, input) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: {
          value: {
            ...observation([label], Date.now() < 500),
            inputNames: input ? ["reference.jpg"] : [],
            confirmedNames: [],
          },
        },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).rejects.toThrow(
      "Attachments did not finish uploading before timeout",
    );
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each(
  ["ref…jpg", "attachment reference.jpg"].flatMap((label) =>
    ["direct", "named", "replacement"].map((mode) => [label, mode] as const),
  ),
)(
  "an incomplete or noun-prefixed ordinary label cannot earn a conversion receipt (%s, %s)",
  async (label, mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const initial = observation([label], true);
    const normal = observation(["reference.jpg"], true);
    const converted = observation(["reference.webp"], false);
    const states = [
      { ...initial, confirmedNames: ["reference.jpg"] },
      ...(mode === "direct"
        ? []
        : mode === "replacement"
          ? [
              observation([], true),
              {
                ...normal,
                imageConversion: { ...normal.imageConversion, controlId: "replacement" },
              },
            ]
          : [normal]),
      {
        ...converted,
        imageConversion: {
          ...converted.imageConversion,
          controlId: mode === "replacement" ? "replacement" : "source-control",
        },
      },
    ];
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).rejects.toThrow(
      "Attachments did not finish uploading before timeout",
    );
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each([
  { name: "ref…jpg", same: true, owned: true, evidence: true, expected: true },
  { name: "ref…jpg", same: true, owned: true, evidence: false, expected: false },
  { name: "ref…jpg", same: true, owned: false, evidence: true, expected: false },
  { name: "ref…jpg", same: false, owned: true, evidence: true, expected: false },
  { name: "reference.jpg", same: true, owned: false, evidence: false, expected: true },
  { name: "reference.webp", same: true, owned: true, evidence: true, expected: false },
  { name: "attachment reference.jpg", same: true, owned: true, evidence: true, expected: true },
  { name: "file reference.jpg", same: true, owned: true, evidence: false, expected: false },
  { name: "attachment reference.jpg", same: false, owned: true, evidence: true, expected: false },
])(
  "final incomplete ordinary guard needs the same physical owner receipt (%j)",
  ({ name, same, owned, evidence, expected }) => {
    const visible = new FakeElement("button", { "aria-label": `Remove ${name}` });
    const original = same ? visible : new FakeElement("button", { "aria-label": "Remove ref…jpg" });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      visible,
    ]);
    new FakeDocument([composer]);
    const renderer = {
      __oracleImageConversionObservation: {
        assigned: true,
        composer,
        control: original,
        ordinaryOnlyName: /^(?:file|attachment) /.test(name) ? name : "ref…jpg",
        ordinaryReceiptControl: owned ? original : null,
        matchesOrdinarySource: (label: string) => label === "reference.jpg",
        invalidated: false,
        unavailable: false,
      },
    };
    const expression = buildIncompleteOrdinaryReceiptGuardExpression(
      "composer",
      JSON.stringify([evidence]),
    );
    const actual = new Function(
      "composer",
      "HTMLElement",
      "window",
      "globalThis",
      `return ${expression};`,
    )(
      composer,
      FakeElement,
      { getComputedStyle: () => ({ display: "block", visibility: "visible" }) },
      renderer,
    );
    expect(actual).toBe(expected);
  },
);

// A single-file verified conversion must count the same non-button removal
// affordances as ordinary per-file evidence, even after FileList is consumed.
test.each([
  ["span", "Remove attachment", true, false, false],
  ["div", "Remove file 2: other.jpg", true, false, false],
  ["span", "Remove other.jpg", true, false, false],
  ["div", "Click to Remove this file", true, false, false],
  ["span", "Remove attachment", false, false, true],
  ["span", "Remove attachment", true, true, true],
  ["span", "Open attachment", true, false, true],
] as const)(
  "final observed-image guard counts supported supplementary removal controls (%s, %s, %s, %s)",
  (tag, label, inside, hidden, expected) => {
    const source = new FakeElement("button", { "aria-label": "Remove reference.webp" });
    const extra = new FakeElement(tag, {
      role: "button",
      "aria-label": label,
      ...(hidden ? { "data-hidden": "true" } : {}),
    });
    const otherCard = new FakeElement("div", { "data-testid": "attachment-chip" }, [extra]);
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      source,
      ...(inside ? [otherCard] : []),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const doc = new FakeDocument([composer, ...(!inside ? [otherCard] : [])]);
    const renderer = {
      __oracleImageConversionObservation: {
        assigned: true,
        assignmentId: "fixture-assignment",
        token: "one-composer",
        composer,
        control: source,
        invalidated: false,
        optimizedName: "reference.webp",
        sourceProcessingSeen: true,
        sourceAttributed: true,
        sourceNameSeen: true,
      },
      __oracleImageCompletionIdentities: { map: new WeakMap([[source, "source-control"]]) },
    };
    const window = {
      getComputedStyle: (node: FakeElement) => ({
        pointerEvents: "auto",
        display: node.hasAttribute("data-hidden") ? "none" : "block",
        visibility: "visible",
      }),
    };
    const expr = buildAttachmentReadyExpressionForTest([
      {
        name: "reference.webp",
        verifiedVisibleName: true,
        receipt: { composerId: "one-composer", controlId: "source-control" },
      },
    ]);
    const actual = new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "window",
      "globalThis",
      `return ${expr};`,
    )(doc, FakeElement, FakeInputElement, window, renderer);
    expect(actual).toBe(expected);
  },
);

test.each([
  ["image: reference.jpg", "Remove image: reference.jpg", "image: reference.jpg"],
  ["file 1: reference.jpg", "Remove file 1: reference.jpg", "file 1: reference.jpg"],
  ["image: reference.jpg", "Remove file 1: image: reference.jpg", "image: reference.jpg"],
  ["image: reference.jpg", "Remove image: reference(1).jpg", "image: reference(1).jpg"],
  ["image: reference.jpg", "Remove image: reference(2).webp", "image: reference(2).webp"],
  ["reference.jpg", "Remove image: reference.jpg", "reference.jpg"],
  ["reference.jpg", "Remove file 1: reference(2).webp", "reference(2).webp"],
  ["image: reference.jpg", "Remove file 1: reference.webp", "reference.webp"],
  ["removebg.png", "Remove file 1: removebg.png", "removebg.png"],
  ["removebg.png", "Remove attachment: removebg(1).png", "removebg(1).png"],
  ["removebg.png", "Remove photo: removebg.webp", "removebg.webp"],
  ["remove reference.jpg", "Remove file 2: remove reference.jpg", "remove reference.jpg"],
] as const)(
  "parses the literal assignment name before stripping a UI noun/index prefix (%s, %s)",
  (original, label, expected) => {
    const removal = new FakeElement("button", { "aria-label": label });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      removal,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const doc = new FakeDocument([composer]);
    const pattern = new RegExp(`^${original.slice(0, -4)}(?:\\([0-9]+\\))?\\.(?:jpg|webp)$`, "iu");
    const renderer = {
      __oracleImageConversionObservation: {
        assigned: true,
        composer,
        token: "literal-composer",
        history: [],
        matchesLiteralName: (name: string) => pattern.test(name),
      },
    };
    const window = {
      getComputedStyle: () => ({ pointerEvents: "auto", display: "block", visibility: "visible" }),
    };
    const actual = new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "window",
      "globalThis",
      `return ${buildImageConversionSnapshotExpression()};`,
    )(doc, FakeElement, FakeInputElement, window, renderer);
    expect(actual).toMatchObject({ visibleRemovalNames: [expected] });
  },
);

test.each([
  ["Remove image: reference.webp", true],
  ["Remove file 1: image: reference.webp", true],
  ["Remove file 1: reference.webp", false],
  ["Remove image: reference(2).webp", false],
] as const)(
  "verified receipt requires the exact literal prefixed output name (%s)",
  (label, expected) => {
    const removal = new FakeElement("button", { "aria-label": label });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      removal,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const doc = new FakeDocument([composer]);
    const renderer = {
      __oracleImageConversionObservation: {
        assigned: true,
        assignmentId: "fixture-assignment",
        composer,
        token: "literal-composer",
        invalidated: false,
        control: removal,
        sourceProcessingSeen: true,
        sourceAttributed: true,
        sourceNameSeen: true,
        optimizedName: "image: reference.webp",
        matchesLiteralName: (name: string) =>
          /^image: reference(?:\([0-9]+\))?\.(jpg|webp)$/.test(name),
      },
      __oracleImageCompletionIdentities: { map: new WeakMap([[removal, "literal-control"]]) },
    };
    const window = {
      getComputedStyle: () => ({ pointerEvents: "auto", display: "block", visibility: "visible" }),
    };
    const expr = buildAttachmentReadyExpressionForTest([
      {
        name: "image: reference.webp",
        verifiedVisibleName: true,
        receipt: { composerId: "literal-composer", controlId: "literal-control" },
      },
    ]);
    const actual = new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "window",
      "globalThis",
      `return ${expr};`,
    )(doc, FakeElement, FakeInputElement, window, renderer);
    expect(actual).toBe(expected);
  },
);

test.each([
  "camera\\reference.jpg",
  path.join("some", "directory", "Reference.PNG"),
  "ordinary.jpeg",
])("baseline and assignment hook preserve the platform-native basename of %s", (input) => {
  const expected = path.basename(input).toLowerCase();
  expect(singleOptimizableImage([input])).toBe(expected);
  const mark = vi.fn();
  new Function(
    "globalThis",
    `return ${buildMarkImageConversionAssignmentExpression(input, "assignment")};`,
  )({ __oracleImageConversionObservation: { mark } });
  expect(mark).toHaveBeenCalledExactlyOnceWith(expected, "assignment");
});

test.skipIf(process.platform === "win32").each([
  ["camera\\reference(1).webp", true],
  ["reference(1).webp", false],
  ["camera\\other.webp", false],
] as const)(
  "POSIX conversion proves only the literal backslash stem (%s)",
  async (output, expected) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const original = "camera\\reference.jpg";
    const initial = observation([original], true);
    const final = observation([output], false);
    const runtime = {
      evaluate: vi.fn(async () => ({ result: { value: Date.now() < 500 ? initial : final } })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      [original],
      undefined,
      "one-composer",
    );
    const assertion = expected
      ? expect(result).resolves.toMatchObject({
          originalName: original,
          displayedName: output,
          receipt: { composerId: "one-composer", controlId: "source-control" },
        })
      : expect(result).rejects.toThrow("Attachments did not finish uploading before timeout");
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each(["attachment reference.jpg", "ref…jpg"])(
  "a physically bound generic card may transition to an ordinary-only label with a valid owner receipt (%s)",
  async (label) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const initial = observation([""], true),
      final = { ...observation([label], false), confirmedNames: ["reference.jpg"] };
    const runtime = {
      evaluate: vi.fn(async () => ({ result: { value: Date.now() < 500 ? initial : final } })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).resolves.toBeUndefined();
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each(
  ["attachment reference.jpg", "ref…jpg"].flatMap((label) =>
    ["input-only", "direct-webp", "named-webp", "replacement", "generic-reversion"].map(
      (mode) => [label, mode] as const,
    ),
  ),
)(
  "generic to ordinary-only never permits unowned, converted or discontinuous evidence (%s, %s)",
  async (label, mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const initial = observation([""], true),
      ordinary = {
        ...observation([label], mode !== "input-only"),
        confirmedNames: mode === "input-only" ? [] : ["reference.jpg"],
        inputNames: mode === "input-only" ? ["reference.jpg"] : [],
      };
    const converted = observation(["reference.webp"], false);
    const states = [
      initial,
      ordinary,
      ...(mode === "input-only"
        ? []
        : mode === "named-webp"
          ? [observation(["reference.jpg"], true), converted]
          : mode === "replacement"
            ? [
                observation([], true),
                {
                  ...converted,
                  imageConversion: { ...converted.imageConversion, controlId: "different" },
                },
              ]
            : mode === "generic-reversion"
              ? [observation([""], true), converted]
              : [converted]),
    ];
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = expect(result).rejects.toThrow(
      "Attachments did not finish uploading before timeout",
    );
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each([true, false])(
  "named to generic completion requires ordinary owner evidence, not native input (%s)",
  async (owned) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const initial = observation(["reference.jpg"], true);
    const final = {
      ...observation([""], false),
      confirmedNames: owned ? ["reference.jpg"] : [],
      inputNames: ["reference.jpg"],
    };
    const runtime = {
      evaluate: vi.fn(async () => ({ result: { value: Date.now() < 500 ? initial : final } })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5_000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = owned
      ? expect(result).resolves.toBeUndefined()
      : expect(result).rejects.toThrow("Attachments did not finish uploading before timeout");
    await vi.advanceTimersByTimeAsync(6_000);
    await assertion;
  },
);

test.each(["webp", "named-webp", "replacement", "gap", "coalesced"] as const)(
  "a named source downgraded to generic cannot acquire any conversion receipt (%s)",
  (mode) => {
    const tracker = new ImageConversionTracker("reference.jpg", "one-composer");
    const source = (
      name: string,
      controlId = "source-control",
      uploading = true,
    ): ImageConversionSnapshot => ({
      composerId: "one-composer",
      controlId,
      visibleRemovalNames: [name],
      state: "ready",
      uploading,
      sourceAttributed: true,
    });
    if (mode === "coalesced") {
      expect(
        tracker.observe({ ...source("", "source-control", false), ordinaryOnlyName: "" }, 0),
      ).toEqual({ wait: false, requireOrdinaryReceipt: true });
    } else {
      tracker.observe(source("reference.jpg"), 0);
      expect(tracker.observe(source(""), 500)).toEqual({
        wait: true,
        requireOrdinaryReceipt: true,
      });
    }
    if (mode === "named-webp" || mode === "coalesced")
      tracker.observe(source("reference.jpg"), 1000);
    if (mode === "gap")
      tracker.observe({ ...source(""), visibleRemovalNames: [], controlId: undefined }, 1000);
    const converted = source(
      "reference.webp",
      mode === "replacement" ? "other" : "source-control",
      false,
    );
    tracker.observe(converted, 1500);
    expect(tracker.observe(converted, 3500)).toEqual({ wait: true });
  },
);

test.each([true, false])("final generic downgrade requires owner receipt (%s)", (valid) => {
  const control = new FakeElement("button", { "aria-label": "Remove attachment" });
  const composer = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    control,
  ]);
  new FakeDocument([composer]);
  const renderer = {
    __oracleImageConversionObservation: {
      assigned: true,
      composer,
      control,
      ordinaryOnlyName: "",
      ordinaryReceiptControl: valid ? control : null,
      matchesOrdinarySource: (label: string) => label === "reference.jpg",
      invalidated: false,
      unavailable: false,
    },
  };
  const expression = buildIncompleteOrdinaryReceiptGuardExpression(
    "composer",
    JSON.stringify([valid]),
  );
  const actual = new Function(
    "composer",
    "HTMLElement",
    "window",
    "globalThis",
    `return ${expression};`,
  )(
    composer,
    FakeElement,
    { getComputedStyle: () => ({ display: "block", visibility: "visible" }) },
    renderer,
  );
  expect(actual).toBe(valid);
});

test.each(
  ["reference", "ref…jpg", "attachment reference.jpg"].flatMap((name) =>
    [true, false].map((owned) => [name, owned] as const),
  ),
)(
  "named image may downgrade to an abbreviated ordinary owner label (%s, %s)",
  async (name, owned) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const original = observation(["reference.jpg"], true);
    const final = {
      ...observation([name], false),
      confirmedNames: owned ? ["reference.jpg"] : [],
      inputNames: ["reference.jpg"],
    };
    const runtime = {
      evaluate: vi.fn(async () => ({ result: { value: Date.now() < 500 ? original : final } })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = owned
      ? expect(result).resolves.toBeUndefined()
      : expect(result).rejects.toThrow("Attachments did not finish uploading before timeout");
    await vi.advanceTimersByTimeAsync(6000);
    await assertion;
  },
);

test.each(
  ["reference", "ref…jpg", "attachment reference.jpg"].flatMap((name) =>
    ["direct-webp", "restored-webp", "replacement"].map((mode) => [name, mode] as const),
  ),
)("named to abbreviated ordinary-only prevents WebP receipt (%s, %s)", (name, mode) => {
  const t = new ImageConversionTracker("reference.jpg", "one-composer");
  const source = (
    label: string,
    controlId = "source-control",
    uploading = true,
  ): ImageConversionSnapshot => ({
    composerId: "one-composer",
    controlId,
    visibleRemovalNames: [label],
    state: "ready",
    uploading,
    sourceAttributed: true,
  });
  t.observe(source("reference.jpg"), 0);
  expect(t.observe(source(name), 500)).toEqual({ wait: true, requireOrdinaryReceipt: true });
  if (mode === "restored-webp") t.observe(source("reference.jpg"), 1000);
  const converted = source(
    "reference.webp",
    mode === "replacement" ? "other" : "source-control",
    false,
  );
  t.observe(converted, 1500);
  expect(t.observe(converted, 3500)).toEqual({ wait: true });
});

test.each([
  "late-owner",
  "during-progress",
  "no-owner",
  "webp-first-owner",
  "different-control",
  "gap",
  "no-named-progress",
] as const)(
  "a pending named progress sample needs continuously bound confirmed ownership (%s)",
  (mode) => {
    const t = new ImageConversionTracker("reference.jpg", "one-composer");
    const snap = (
      name: string,
      uploading: boolean,
      attributed: boolean,
      controlId = "source-control",
    ): ImageConversionSnapshot => ({
      composerId: "one-composer",
      controlId,
      visibleRemovalNames: [name],
      uploading,
      state: "ready",
      sourceAttributed: attributed,
    });
    t.observe(snap("", true, false), 0);
    t.observe(snap("reference.jpg", mode !== "no-named-progress", mode === "during-progress"), 100);
    if (mode === "gap")
      t.observe({ ...snap("", false, false), visibleRemovalNames: [], controlId: undefined }, 150);
    t.observe(
      snap(
        "reference.jpg",
        false,
        !["no-owner", "webp-first-owner"].includes(mode),
        mode === "different-control" ? "other" : "source-control",
      ),
      200,
    );
    const converted = snap(
      "reference.webp",
      false,
      mode !== "no-owner",
      mode === "different-control" ? "other" : "source-control",
    );
    t.observe(converted, 300);
    const result = t.observe(converted, 2000);
    expect(Boolean(result.verified)).toBe(mode === "late-owner" || mode === "during-progress");
  },
);

test.each([
  ["reference", "attachment reference.jpg", true],
  ["ref…jpg", "reference", true],
  ["reference", "attachment reference(1).jpg", true],
  ["reference", "ref…jpg", true],
  ["reference", "ref…(2).jpg", true],
  ["reference", "reference (2-3)", true],
  ["reference", "unrelated", false],
  ["reference", "copy…jpg", false],
  ["reference", "ref…png", false],
  ["reference", "ref…webp", false],
  ["reference", "", false],
  ["reference", "reference.webp", false],
] as [string, string, boolean][])(
  "permanent ordinary-only latch may follow a later source-matching abbreviated label (%s, %s)",
  (first, latest, valid) => {
    const t = new ImageConversionTracker("reference.jpg", "one-composer");
    const sample = (name: string, uploading = true): ImageConversionSnapshot => ({
      composerId: "one-composer",
      controlId: "same-control",
      visibleRemovalNames: [name],
      uploading,
      state: "ready",
      sourceAttributed: true,
    });
    t.observe(sample("reference.jpg"), 0);
    expect(t.observe(sample(first), 100)).toEqual({ wait: true, requireOrdinaryReceipt: true });
    expect(t.observe(sample(latest, false), 200)).toEqual(
      valid ? { wait: false, requireOrdinaryReceipt: true } : { wait: true },
    );
    if (valid) t.observe(sample("reference.jpg"), 300);
    t.observe(sample("reference.webp", false), 400);
    expect(t.observe(sample("reference.webp", false), 2000)).toEqual({ wait: true });
  },
);

test.each([true, false])(
  "latest source-matching ordinary-only relabel still needs the established owner receipt (%s)",
  async (owned) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const states = [
      observation(["reference.jpg"], true),
      observation(["reference"], true),
      {
        ...observation(["attachment reference.jpg"], false),
        confirmedNames: owned ? ["reference.jpg"] : [],
        inputNames: ["reference.jpg"],
      },
    ];
    const runtime = {
      evaluate: vi.fn(async () => ({
        result: { value: states[Math.min(Math.floor(Date.now() / 500), states.length - 1)] },
      })),
    } as unknown as ChromeClient["Runtime"];
    const result = waitForAttachmentCompletion(
      runtime,
      5000,
      ["reference.jpg"],
      undefined,
      "one-composer",
    );
    const assertion = owned
      ? expect(result).resolves.toBeUndefined()
      : expect(result).rejects.toThrow("Attachments did not finish uploading before timeout");
    await vi.advanceTimersByTimeAsync(6000);
    await assertion;
  },
);

test.each(["unrelated…jpg", "unrelated", "else…jpg", "ref…png", "reference-copy.jpg"])(
  "the first named-to-incomplete downgrade must match the source (%s)",
  (label) => {
    for (const claimed of [true, false]) {
      const t = new ImageConversionTracker("reference.jpg", "one-composer");
      const initial: ImageConversionSnapshot = {
        composerId: "one-composer",
        controlId: "control",
        visibleRemovalNames: ["reference.jpg"],
        state: "ready",
        uploading: true,
        sourceAttributed: true,
      };
      t.observe(initial, 0);
      const final = {
        ...initial,
        visibleRemovalNames: [label],
        uploading: false,
        ...(claimed ? { ordinaryOnlyName: label } : {}),
      };
      expect(t.observe(final, 500)).toEqual({ wait: true });
      expect(
        t.observe(
          { ...initial, visibleRemovalNames: ["attachment reference.jpg"], uploading: false },
          1000,
        ),
      ).toEqual({ wait: true });
    }
  },
);

test.each(["unrelated…jpg", "unrelated", "ref…png", "attachment unrelated", "attachment ref-copy"])(
  "the first generic-to-incomplete relabel cannot inherit the owner's receipt (%s)",
  (label) => {
    for (const claimed of [true, false]) {
      const t = new ImageConversionTracker("reference.jpg", "one-composer");
      const initial: ImageConversionSnapshot = {
        composerId: "one-composer",
        controlId: "control",
        visibleRemovalNames: [""],
        state: "disabled",
        uploading: true,
        sourceAttributed: true,
      };
      t.observe(initial, 0);
      expect(
        t.observe(
          {
            ...initial,
            visibleRemovalNames: [label],
            uploading: false,
            state: "ready",
            ...(claimed ? { ordinaryOnlyName: label } : {}),
          },
          500,
        ),
      ).toEqual({ wait: true });
      expect(
        t.observe(
          { ...initial, visibleRemovalNames: ["reference.jpg"], uploading: false, state: "ready" },
          1000,
        ),
      ).toEqual({ wait: true });
    }
  },
);

test.each([
  "attachment reference",
  "file 2 reference(1)",
  "image reference (2-1)",
  "photo reference.jpg",
])("noun-prefixed source stem/alias preserves only ordinary-owner readiness (%s)", (label) => {
  for (const first of ["", "reference.jpg"]) {
    for (const claimed of [true, false]) {
      const t = new ImageConversionTracker("reference.jpg", "one-composer");
      const initial: ImageConversionSnapshot = {
        composerId: "one-composer",
        controlId: "control",
        visibleRemovalNames: [first],
        state: "disabled",
        uploading: true,
        sourceAttributed: first !== "",
      };
      t.observe(initial, 0);
      expect(
        t.observe(
          {
            ...initial,
            visibleRemovalNames: [label],
            uploading: false,
            state: "ready",
            ...(claimed ? { ordinaryOnlyName: label } : {}),
          },
          500,
        ),
      ).toEqual({ wait: false, requireOrdinaryReceipt: true });
      expect(
        t.observe(
          { ...initial, visibleRemovalNames: ["reference.webp"], uploading: false, state: "ready" },
          1000,
        ),
      ).toEqual({ wait: true });
    }
  }
});

function imageObserverFixture(composer: FakeElement) {
  const doc = new FakeDocument([composer]);
  const renderer: Record<string, unknown> = {};
  const window = {
    getComputedStyle: () => ({ pointerEvents: "auto", display: "block", visibility: "visible" }),
  };
  class Observer {
    observe() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  }
  const evaluate = (expression: string) =>
    new Function(
      "document",
      "HTMLElement",
      "HTMLInputElement",
      "window",
      "globalThis",
      "MutationObserver",
      `return ${expression};`,
    )(doc, FakeElement, FakeInputElement, window, renderer, Observer);
  const runtime = {
    evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
      result: { value: evaluate(expression) },
    })),
  } as unknown as ChromeClient["Runtime"];
  const start = async (name = "reference.jpg") => {
    const token = await captureImageConversionBaseline(runtime, [name]);
    expect(token).toBeDefined();
    evaluate(buildMarkImageConversionAssignmentExpression(name, "assignment"));
    return token;
  };
  const sample = (records: unknown[]) => {
    const observed = renderer.__oracleImageConversionObservation as {
      sample: (records: unknown[]) => void;
    };
    observed.sample(records);
    return evaluate(buildImageConversionSnapshotExpression()) as ImageConversionSnapshot | null;
  };
  return { doc, start, sample, renderer };
}

function childRecord(target: FakeElement, addedNodes: FakeElement[], removedNodes: FakeElement[]) {
  return { type: "childList", target, addedNodes, removedNodes };
}

test.each([false, true])(
  "historical attachment scope includes the composer root before a detached wrapper loses it (root relabel=%s)",
  async (relabelRoot) => {
    const composer = new FakeElement("form", { "data-testid": "composer-attachments" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const fixture = imageObserverFixture(composer);
    await fixture.start();
    const wrapper = new FakeElement("div");
    const source = new FakeElement("span", {
      role: "button",
      "aria-label": "Remove reference.jpg",
    });
    const surviving = new FakeElement("span", {
      role: "button",
      "aria-label": "Remove reference.jpg",
    });
    const other = new FakeElement("div", { "data-testid": "attachment-chip" }, [surviving]);
    composer.append(wrapper);
    wrapper.append(source);
    composer.append(other);
    source.remove();
    wrapper.remove();
    const records: unknown[] = [
      childRecord(composer, [wrapper], []),
      childRecord(wrapper, [source], []),
      childRecord(composer, [other], []),
      childRecord(wrapper, [], [source]),
      childRecord(composer, [], [wrapper]),
    ];
    if (relabelRoot) {
      composer.setAttribute("data-testid", "composer");
      records.push({
        type: "attributes",
        target: composer,
        attributeName: "data-testid",
        oldValue: "composer-attachments",
      });
    }
    expect(fixture.sample(records)).toMatchObject({ invalidated: true });
    surviving.setAttribute("aria-label", "Remove reference.webp");
    expect(fixture.sample([])).toMatchObject({ invalidated: true });
  },
);

test.each(["same", "editor-gap", "editor-replacement", "control-replacement"])(
  "form-free composer continuity depends on the bound editor and control across missing Send (%s)",
  async (mode) => {
    const editor = new FakeElement("textarea", { id: "prompt-textarea" });
    const send = new FakeElement("button", { "data-testid": "send-button" });
    const composer = new FakeElement("div", {}, [editor, new FakeInputElement([]), send]);
    const fixture = imageObserverFixture(composer);
    const token = await fixture.start();
    const source = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    composer.append(source);
    const initial = fixture.sample([childRecord(composer, [source], [])]);
    expect(initial).toMatchObject({ composerId: token, state: "ready", invalidated: false });
    send.remove();
    const absent = fixture.sample([childRecord(composer, [], [send])]);
    expect(absent).toMatchObject({
      composerId: token,
      controlId: initial?.controlId,
      state: "missing",
      invalidated: false,
    });
    const records: unknown[] = [];
    if (mode === "editor-gap" || mode === "editor-replacement") {
      editor.remove();
      const retained =
        mode === "editor-gap" ? editor : new FakeElement("textarea", { id: "prompt-textarea" });
      composer.append(retained);
      records.push(childRecord(composer, [], [editor]), childRecord(composer, [retained], []));
    } else if (mode === "control-replacement") {
      source.remove();
      const newSource = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
      composer.append(newSource);
      records.push(childRecord(composer, [], [source]), childRecord(composer, [newSource], []));
    }
    composer.append(send);
    records.push(childRecord(composer, [send], []));
    const restored = fixture.sample(records);
    if (mode === "same") {
      expect(restored).toMatchObject({
        composerId: token,
        controlId: initial?.controlId,
        state: "ready",
        invalidated: false,
      });
    } else expect(restored).toMatchObject({ invalidated: true });
  },
);

test.each(["scoped", "outside", "unsupported"])(
  "pre-source records include already-mounted attribute-only removal identities (%s)",
  async (scope) => {
    const candidate = new FakeElement("span", { role: "button" });
    const wrapper = new FakeElement(
      "div",
      scope === "unsupported" ? {} : { "data-testid": "attachment-chip" },
      [candidate],
    );
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
      ...(scope === "outside" ? [] : [wrapper]),
    ]);
    const fixture = imageObserverFixture(composer);
    if (scope === "outside") fixture.doc.body.append(wrapper);
    const token = await fixture.start();
    // The exact existing node acquired and lost its recognized label with
    // no childList change to that node. Another same-named card was added.
    candidate.setAttribute("aria-label", "Remove reference.jpg");
    candidate.setAttribute("aria-label", "");
    const source = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    composer.append(source);
    const observed = fixture.sample([
      { type: "attributes", attributeName: "aria-label", target: candidate, oldValue: null },
      {
        type: "attributes",
        attributeName: "aria-label",
        target: candidate,
        oldValue: "Remove reference.jpg",
      },
      childRecord(composer, [source], []),
    ]);
    expect(candidate.isConnected).toBe(true);
    expect(observed).toMatchObject({ composerId: token, invalidated: scope === "scoped" });
  },
);

test.each([
  ["reference(1)…", true],
  ["reference(1).j…", true],
  ["attachment reference (2-1)…", true],
  ["ref…(1).jpg", true],
  ["…ference.jpg", true],
  ["⋯ference(2).jpg", true],
  ["...ference.jpg", true],
  ["attachment …ference.jpg", true],
  ["…unrelated.jpg", false],
  ["…ference.webp", false],
  ["….jpg", false],
  ["…jpg", false],
  ["…(2).jpg", false],
  ["…", false],
  ["other(1)…", false],
  ["reference(1).p…", false],
  ["reference(non-numeric)…", false],
  ["refer(1)…jpg", false],
  ["reference(1)…(2).jpg", false],
] as const)(
  "collision suffix on either retained side of a truncation remains ordinary only (%s)",
  (label, allowed) => {
    for (const claimed of [false, true]) {
      const tracker = new ImageConversionTracker("reference.jpg", "one-composer");
      const first: ImageConversionSnapshot = {
        composerId: "one-composer",
        controlId: "same-control",
        visibleRemovalNames: ["reference.jpg"],
        uploading: true,
        state: "disabled",
        sourceAttributed: true,
      };
      tracker.observe(first, 0);
      const downgraded = tracker.observe(
        {
          ...first,
          visibleRemovalNames: [label],
          uploading: false,
          state: "ready",
          ...(claimed ? { ordinaryOnlyName: label } : {}),
        },
        500,
      );
      expect(downgraded).toEqual(
        allowed ? { wait: false, requireOrdinaryReceipt: true } : { wait: true },
      );
      const webp = {
        ...first,
        visibleRemovalNames: ["reference.webp"],
        uploading: false,
        state: "ready" as const,
      };
      expect(tracker.observe(webp, 1000)).toEqual({ wait: true });
      expect(tracker.observe(webp, 3000)).toEqual({ wait: true });
    }
  },
);

test.each([
  ["do-not-remove-bg.jpg", "do-not-remove-bg.jpg", false],
  ["do-not-remove-bg.jpg", "do-not-remove-bg(1).jpg", false],
  ["remove reference.jpg", "remove reference.jpg", false],
  ["do-not-remove-bg.jpg", "Click to remove do-not-remove-bg.jpg", true],
  ["do-not-remove-bg.jpg", "attachment-remove-control", true],
] as const)(
  "filename-only grouping labels do not compete with the real removal action (%s, %s)",
  async (original, wrapperLabel, secondAction) => {
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const f = imageObserverFixture(composer);
    // The helper's exact source in this exercise is normally reference.jpg;
    // install the corresponding assignment for each literal filename instead.
    const token = await f.start(original);
    const removal = new FakeElement("button", { "aria-label": "Remove file 1: " + original });
    const wrapper = new FakeElement(
      "div",
      {
        "data-testid": "attachment-chip",
        role: "group",
        "aria-label": secondAction ? original : wrapperLabel,
      },
      [removal],
    );
    if (secondAction)
      wrapper.append(new FakeElement("span", { role: "button", "aria-label": wrapperLabel }));
    composer.append(wrapper);
    const snapshot = f.sample([childRecord(composer, [wrapper], [])]);
    expect(snapshot).toMatchObject({
      composerId: token,
      visibleRemovalNames: secondAction ? [original, ""] : [original],
      invalidated: secondAction,
    });
  },
);

test.each([
  ["button", "", true],
  ["span", "button", true],
  ["div", "group", false],
] as const)(
  "a literal Remove-prefixed alias cannot hide a real or ambiguous actionable removal (%s/%s)",
  (tag, role, extraAction) => {
    const source = new FakeElement("button", {
      "aria-label": "Remove file 1: remove reference.webp",
    });
    const second = new FakeElement(tag, {
      role,
      "aria-label": "Remove reference.webp",
    });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("div", { "data-testid": "attachment-chip" }, [source]),
      new FakeElement("div", { "data-testid": "attachment-chip" }, [second]),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const doc = new FakeDocument([composer]);
    const renderer = {
      __oracleImageConversionObservation: {
        assigned: true,
        assignmentId: "fixture-assignment",
        composer,
        token: "literal-composer",
        invalidated: false,
        control: source,
        sourceProcessingSeen: true,
        sourceAttributed: true,
        sourceNameSeen: true,
        optimizedName: "remove reference.webp",
        history: [],
        matchesLiteralName: (name: string) =>
          /^remove reference(?:\([0-9]+\))?\.(jpg|webp)$/iu.test(name),
      },
      __oracleImageCompletionIdentities: { map: new WeakMap([[source, "literal-control"]]) },
    };
    const window = {
      getComputedStyle: () => ({ pointerEvents: "auto", display: "block", visibility: "visible" }),
    };
    const expression = buildAttachmentReadyExpressionForTest([
      {
        name: "remove reference.webp",
        verifiedVisibleName: true,
        receipt: { composerId: "literal-composer", controlId: "literal-control" },
      },
    ]);
    const evaluate = (expr: string) =>
      new Function(
        "document",
        "HTMLElement",
        "HTMLInputElement",
        "window",
        "globalThis",
        `return ${expr};`,
      )(doc, FakeElement, FakeInputElement, window, renderer);
    expect(evaluate(buildImageConversionSnapshotExpression())).toMatchObject({
      visibleRemovalNames: extraAction
        ? ["remove reference.webp", "reference.webp"]
        : ["remove reference.webp"],
    });
    expect(evaluate(expression)).toBe(!extraAction);
  },
);

test.each(["scoped", "outside", "unsupported", "continuous"])(
  "same-batch scope-only attributes must preserve pre-source physical control ambiguity (%s)",
  async (mode) => {
    const original = new FakeElement("span", {
      role: "button",
      "aria-label": "Remove reference.jpg",
    });
    const wrapper = new FakeElement("div", {}, [new FakeElement("div", {}, [original])]);
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
      ...(mode === "outside" ? [] : [wrapper]),
    ]);
    const fixture = imageObserverFixture(composer);
    if (mode === "outside") fixture.doc.body.append(wrapper);
    const token = await fixture.start();
    const priorScope = mode === "unsupported" ? "unrelated-pane" : "attachment-chip";
    wrapper.setAttribute("data-testid", priorScope);
    const records: unknown[] = [
      { type: "attributes", attributeName: "data-testid", target: wrapper, oldValue: null },
    ];
    if (mode !== "continuous") {
      wrapper.setAttribute("data-testid", "unrelated-pane");
      records.push({
        type: "attributes",
        attributeName: "data-testid",
        target: wrapper,
        oldValue: priorScope,
      });
      const survivor = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
      composer.append(survivor);
      records.push(childRecord(composer, [survivor], []));
    } else {
      wrapper.setAttribute("data-testid", "upload-card");
      records.push({
        type: "attributes",
        attributeName: "data-testid",
        target: wrapper,
        oldValue: priorScope,
      });
    }
    const state = fixture.sample(records);
    expect(original.isConnected).toBe(true);
    expect(state).toMatchObject({ composerId: token, invalidated: mode === "scoped" });
  },
);

test.each([true, false])(
  "history uses the recorded removal parent, not a later rich-text editor parent (original outside=%s)",
  async (outside) => {
    const editor = new FakeElement("div", {
      id: "prompt-textarea",
      contenteditable: "true",
      role: "textbox",
    });
    const chip = new FakeElement("div", { "data-testid": "attachment-chip" });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      editor,
      chip,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const fixture = imageObserverFixture(composer);
    const token = await fixture.start();
    const a = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    const originalParent = outside ? chip : editor;
    originalParent.append(a);
    chip.append(b);
    const records = [childRecord(originalParent, [a], []), childRecord(chip, [b], [])];
    if (outside) {
      a.remove();
      editor.append(a);
      records.push(childRecord(chip, [], [a]), childRecord(editor, [a], []));
    }
    expect(a.isConnected).toBe(true);
    const snapshot = fixture.sample(records);
    expect(snapshot).toMatchObject({
      composerId: token,
      visibleRemovalNames: ["reference.jpg"],
      invalidated: outside,
    });
    b.setAttribute("aria-label", "Remove reference.webp");
    if (outside) expect(fixture.sample([])).toMatchObject({ invalidated: true });
  },
);

test.each([
  "continuous",
  "preexisting",
  "interrupted",
  "label-loss",
  "unrecognized-label",
] as const)(
  "a fresh unlabelled physical mount across deliveries permits only a true first label (%s)",
  async (mode) => {
    const source = new FakeElement("button");
    const chip = new FakeElement(
      "div",
      { "data-testid": "attachment-chip" },
      mode === "preexisting" ? [source] : [],
    );
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      chip,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start();
    if (mode !== "preexisting") {
      chip.append(source);
      expect(f.sample([childRecord(chip, [source], [])])).toMatchObject({
        visibleRemovalNames: [],
        invalidated: false,
      });
    }
    if (mode === "interrupted") {
      source.remove();
      f.sample([childRecord(chip, [], [source])]);
      chip.append(source);
      f.sample([childRecord(chip, [source], [])]);
    }
    if (mode === "unrecognized-label") {
      source.setAttribute("aria-label", "Open file");
      f.sample([
        { type: "attributes", attributeName: "aria-label", target: source, oldValue: null },
      ]);
      source.setAttribute("aria-label", "");
      f.sample([
        { type: "attributes", attributeName: "aria-label", target: source, oldValue: "Open file" },
      ]);
    }
    source.setAttribute("aria-label", "Remove file 1: reference.jpg");
    const progress = new FakeElement("div", { "data-state": "uploading" });
    composer.append(progress);
    const sample = f.sample([
      {
        type: "attributes",
        attributeName: "aria-label",
        target: source,
        oldValue: mode === "unrecognized-label" ? "" : null,
      },
      childRecord(composer, [progress], []),
    ]);
    const seen = f.renderer.__oracleImageConversionObservation as {
      unavailable: boolean;
      sourceNameSeen: boolean;
      sourceProcessingSeen: boolean;
      invalidated: boolean;
      control: unknown;
    };
    if (mode !== "continuous" && mode !== "label-loss") {
      expect(seen.sourceProcessingSeen).toBe(false);
      expect(seen.unavailable || seen.invalidated).toBe(true);
      return;
    }
    expect(sample).toMatchObject({
      composerId: token,
      visibleRemovalNames: ["reference.jpg"],
      sourceAttributed: true,
      uploading: true,
      invalidated: false,
    });
    expect(seen.control).toBe(source);
    expect(seen.sourceProcessingSeen).toBe(true);
    if (mode === "label-loss") {
      source.setAttribute("aria-label", "Remove reference.jpg");
      f.sample([
        {
          type: "attributes",
          attributeName: "aria-label",
          target: source,
          oldValue: "Remove file 1: reference.jpg",
        },
        { type: "attributes", attributeName: "aria-label", target: source, oldValue: null },
      ]);
      expect(seen.invalidated).toBe(true);
      return;
    }
    source.setAttribute("aria-label", "Remove reference.webp");
    progress.remove();
    const converted = f.sample([
      {
        type: "attributes",
        attributeName: "aria-label",
        target: source,
        oldValue: "Remove file 1: reference.jpg",
      },
      childRecord(composer, [], [progress]),
    ]);
    expect(converted).toMatchObject({
      visibleRemovalNames: ["reference.webp"],
      sourceAttributed: true,
      uploading: false,
      invalidated: false,
      controlId: sample?.controlId,
    });
  },
);

test.each(["outside-to-editor", "editor-only", "editor-to-outside", "foreign-to-inside"] as const)(
  "recorded mutation-target ancestry survives a wrapper moving across the editor boundary (%s)",
  async (mode) => {
    const editor = new FakeElement("div", {
      id: "prompt-textarea",
      contenteditable: "true",
      role: "textbox",
    });
    const wrapper = new FakeElement("div", { "data-testid": "attachment-chip" });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      editor,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const foreign = new FakeElement("aside");
    const initialParent =
      mode === "outside-to-editor" ? composer : mode === "foreign-to-inside" ? foreign : editor;
    initialParent.append(wrapper);
    const fixture = imageObserverFixture(composer);
    fixture.doc.body.append(foreign);
    const token = await fixture.start();
    const a = new FakeElement("span", { role: "button", "aria-label": "Remove reference.jpg" });
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    wrapper.append(a);
    a.remove();
    const records = [childRecord(wrapper, [a], []), childRecord(wrapper, [], [a])];
    if (mode !== "editor-only") {
      const newParent = mode === "outside-to-editor" ? editor : composer;
      wrapper.remove();
      newParent.append(wrapper);
      records.push(
        childRecord(initialParent, [], [wrapper]),
        childRecord(newParent, [wrapper], []),
      );
    }
    composer.append(b);
    records.push(childRecord(composer, [b], []));
    expect(wrapper.isConnected).toBe(true);
    expect(a.isConnected).toBe(false);
    const first = fixture.sample(records);
    expect(first).toMatchObject({
      composerId: token,
      visibleRemovalNames: ["reference.jpg"],
      invalidated: mode === "outside-to-editor",
    });
  },
);

test.each([
  ["false", "true", true],
  ["true", "false", false],
  [null, "true", true],
  ["true", null, false],
] as const)(
  "replay contenteditable boundary values at a historical removal, not final DOM (%s→%s)",
  async (initial, final, invalidated) => {
    // The same physical wrapper stays connected; only its editor boundary changes.
    const wrap = new FakeElement("div", {
      "data-testid": "attachment-chip",
      ...(initial === null ? {} : { contenteditable: initial }),
    });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      wrap,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start();
    const a = new FakeElement("span", { role: "button", "aria-label": "Remove reference.jpg" });
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    wrap.append(a);
    a.remove();
    if (final === null) wrap.removeAttribute("contenteditable");
    else wrap.setAttribute("contenteditable", final);
    composer.append(b);
    const observed = f.sample([
      childRecord(wrap, [a], []),
      childRecord(wrap, [], [a]),
      { type: "attributes", attributeName: "contenteditable", target: wrap, oldValue: initial },
      childRecord(composer, [b], []),
    ]);
    expect(wrap.isConnected).toBe(true);
    expect(a.isConnected).toBe(false);
    expect(observed).toMatchObject({
      composerId: token,
      visibleRemovalNames: ["reference.jpg"],
      invalidated,
    });
  },
);

test.each([false, true])(
  "multiple same-batch boundary flips classify the actual intermediate editor status (%s)",
  async (intermediateEditor) => {
    const initial = intermediateEditor ? "false" : "true";
    const intermediate = intermediateEditor ? "true" : "false";
    const wrapper = new FakeElement("div", {
      "data-testid": "attachment-chip",
      contenteditable: initial,
    });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      wrapper,
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const fixture = imageObserverFixture(composer);
    const token = await fixture.start();
    const a = new FakeElement("span", { role: "button", "aria-label": "Remove reference.jpg" });
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    wrapper.setAttribute("contenteditable", intermediate);
    wrapper.append(a);
    a.remove();
    wrapper.setAttribute("contenteditable", initial);
    composer.append(b);
    const result = fixture.sample([
      { type: "attributes", attributeName: "contenteditable", target: wrapper, oldValue: initial },
      childRecord(wrapper, [a], []),
      childRecord(wrapper, [], [a]),
      {
        type: "attributes",
        attributeName: "contenteditable",
        target: wrapper,
        oldValue: intermediate,
      },
      childRecord(composer, [b], []),
    ]);
    expect(result).toMatchObject({
      composerId: token,
      visibleRemovalNames: ["reference.jpg"],
      invalidated: !intermediateEditor,
    });
  },
);

test.each([true, false])(
  "a detached scoped opaque control retains the role it actually had at removal (%s)",
  async (wasAction) => {
    const wrapper = new FakeElement("div", { "data-testid": "attachment-chip" });
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
      wrapper,
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start();
    const a = new FakeElement("span", {
      role: wasAction ? "button" : "group",
      "aria-label": "Click to remove this file",
    });
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    wrapper.append(a);
    a.remove();
    a.setAttribute("role", wasAction ? "group" : "button");
    composer.append(b);
    const observed = f.sample([
      childRecord(wrapper, [a], []),
      childRecord(wrapper, [], [a]),
      {
        type: "attributes",
        attributeName: "role",
        target: a,
        oldValue: wasAction ? "button" : "group",
      },
      childRecord(composer, [b], []),
    ]);
    expect(observed).toMatchObject({ composerId: token, invalidated: wasAction });
  },
);

test.each([
  ["false", "true", true],
  ["true", "false", false],
] as const)(
  "attribute-only transient control uses editor ancestry as of its recorded label (%s→%s)",
  async (initial, final, invalidated) => {
    const a = new FakeElement("span", { role: "button" });
    const wrapper = new FakeElement(
      "div",
      {
        "data-testid": "attachment-chip",
        contenteditable: initial,
      },
      [a],
    );
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
      wrapper,
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start();
    a.setAttribute("aria-label", "Remove reference.jpg");
    a.removeAttribute("aria-label");
    wrapper.setAttribute("contenteditable", final);
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    composer.append(b);
    const observed = f.sample([
      { type: "attributes", attributeName: "aria-label", target: a, oldValue: null },
      {
        type: "attributes",
        attributeName: "aria-label",
        target: a,
        oldValue: "Remove reference.jpg",
      },
      { type: "attributes", attributeName: "contenteditable", target: wrapper, oldValue: initial },
      childRecord(composer, [b], []),
    ]);
    expect(a.isConnected).toBe(true);
    expect(observed).toMatchObject({ composerId: token, invalidated });
  },
);

test.each([
  "image: reference",
  "image: reference(1)",
  "file 1: reference",
  "attachment: reference (2-1)",
])(
  "literal prefixed extensionless basename stays ordinary-only on the same physical control (%s)",
  async (stem) => {
    const original = stem.replace(/\s*\([0-9-]+\)$/, "") + ".jpg";
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start(original);
    const a = new FakeElement("button", { "aria-label": "Remove " + original });
    composer.append(a);
    const initial = f.sample([childRecord(composer, [a], [])]);
    a.setAttribute("aria-label", "Remove " + stem);
    const ordinary = f.sample([
      {
        type: "attributes",
        attributeName: "aria-label",
        target: a,
        oldValue: "Remove " + original,
      },
    ]);
    expect(ordinary).toMatchObject({
      composerId: token,
      controlId: initial?.controlId,
      visibleRemovalNames: [stem],
      ordinaryOnlyName: stem,
      invalidated: false,
    });
    a.setAttribute("aria-label", "Remove " + original.replace(/\.jpg$/, ".webp"));
    expect(
      f.sample([
        { type: "attributes", attributeName: "aria-label", target: a, oldValue: "Remove " + stem },
      ]),
    ).toMatchObject({ invalidated: true });
  },
);

test("literal extensionless parser cannot hide a separate scoped remove affordance", async () => {
  const composer = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    new FakeElement("button", { "data-testid": "send-button" }),
  ]);
  const f = imageObserverFixture(composer);
  const token = await f.start("remove reference.jpg");
  const a = new FakeElement("button", { "aria-label": "Remove file 1: remove reference.jpg" });
  const b = new FakeElement("span", { "aria-label": "Remove reference" });
  const wrapper = new FakeElement("div", { "data-testid": "attachment-chip" }, [a, b]);
  composer.append(wrapper);
  expect(f.sample([childRecord(composer, [wrapper], [])])).toMatchObject({
    composerId: token,
    visibleRemovalNames: ["remove reference.jpg", "reference"],
    invalidated: true,
  });
});

test.each(["scoped", "editor", "outside", "nonchip"])(
  "role-only transient opaque action is included only within the active attachment scope (%s)",
  async (kind) => {
    const candidate = new FakeElement("span", {
      "aria-label": "Click to remove this file",
      role: "group",
    });
    const wrapper = new FakeElement(
      "div",
      {
        ...(kind === "nonchip" ? {} : { "data-testid": "attachment-chip" }),
        ...(kind === "editor" ? { contenteditable: "true" } : {}),
      },
      [candidate],
    );
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
      ...(kind === "outside" ? [] : [wrapper]),
    ]);
    const f = imageObserverFixture(composer);
    if (kind === "outside") f.doc.body.append(wrapper);
    const token = await f.start();
    candidate.setAttribute("role", "button");
    candidate.setAttribute("role", "group");
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    composer.append(b);
    expect(
      f.sample([
        { type: "attributes", attributeName: "role", target: candidate, oldValue: "group" },
        { type: "attributes", attributeName: "role", target: candidate, oldValue: "button" },
        childRecord(composer, [b], []),
      ]),
    ).toMatchObject({ composerId: token, invalidated: kind === "scoped" });
  },
);

test.each([
  ["image: reference.jpg", "image: ref…jpg", true],
  ["image: reference.jpg", "image: ref…(1).jpg", true],
  ["file 1: reference.jpg", "file 1: ref…jpg", true],
  ["image: reference.jpg", "image: bogus…jpg", false],
  ["image: reference.jpg", "image: ref…webp", false],
  ["reference.jpg", "image: ref…jpg", true],
] as const)(
  "literal truncated prefix is preserved for source-specific ordinary owner only (%s / %s)",
  async (original, truncated, allowed) => {
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start(original);
    const a = new FakeElement("button", { "aria-label": "Remove " + original });
    composer.append(a);
    const initial = f.sample([childRecord(composer, [a], [])]);
    a.setAttribute("aria-label", "Remove " + truncated);
    const ordinary = f.sample([
      {
        type: "attributes",
        attributeName: "aria-label",
        target: a,
        oldValue: "Remove " + original,
      },
    ]);
    if (allowed) {
      const expected =
        original.startsWith("image:") || original.startsWith("file 1:")
          ? truncated
          : truncated.replace(/^image: /, "");
      expect(ordinary).toMatchObject({
        composerId: token,
        controlId: initial?.controlId,
        visibleRemovalNames: [expected],
        ordinaryOnlyName: expected,
        invalidated: false,
      });
      a.setAttribute("aria-label", "Remove " + original.replace(/\.jpg$/, ".webp"));
      expect(
        f.sample([
          {
            type: "attributes",
            attributeName: "aria-label",
            target: a,
            oldValue: "Remove " + truncated,
          },
        ]),
      ).toMatchObject({ invalidated: true });
    } else expect(ordinary).toMatchObject({ invalidated: true });
  },
);

test("role and label must coexist at the recorded position, not merely in the same batch", async () => {
  const a = new FakeElement("span", { role: "group", "aria-label": "Click to remove this file" });
  const wrapper = new FakeElement("div", { "data-testid": "attachment-chip" }, [a]);
  const composer = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    new FakeElement("button", { "data-testid": "send-button" }),
    wrapper,
  ]);
  const f = imageObserverFixture(composer);
  const token = await f.start();
  a.setAttribute("aria-label", "View this file");
  a.setAttribute("role", "button");
  a.setAttribute("role", "group");
  a.setAttribute("aria-label", "Click to remove this file");
  const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
  composer.append(b);
  expect(
    f.sample([
      {
        type: "attributes",
        attributeName: "aria-label",
        target: a,
        oldValue: "Click to remove this file",
      },
      { type: "attributes", attributeName: "role", target: a, oldValue: "group" },
      { type: "attributes", attributeName: "role", target: a, oldValue: "button" },
      { type: "attributes", attributeName: "aria-label", target: a, oldValue: "View this file" },
      childRecord(composer, [b], []),
    ]),
  ).toMatchObject({ composerId: token, invalidated: false });
});

test.each([
  ["false", "true", true],
  ["true", "false", false],
] as const)(
  "scope-only transient controls use the actual editor boundary at scope mutation (%s→%s)",
  async (before, after, invalidated) => {
    const a = new FakeElement("span", { role: "button", "aria-label": "Remove reference.jpg" });
    const wrapper = new FakeElement("div", { contenteditable: before }, [a]);
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
      wrapper,
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start();
    wrapper.setAttribute("data-testid", "attachment-chip");
    wrapper.removeAttribute("data-testid");
    wrapper.setAttribute("contenteditable", after);
    const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
    composer.append(b);
    expect(
      f.sample([
        { type: "attributes", attributeName: "data-testid", target: wrapper, oldValue: null },
        {
          type: "attributes",
          attributeName: "data-testid",
          target: wrapper,
          oldValue: "attachment-chip",
        },
        { type: "attributes", attributeName: "contenteditable", target: wrapper, oldValue: before },
        childRecord(composer, [b], []),
      ]),
    ).toMatchObject({ composerId: token, invalidated });
  },
);

test("scope-only history cannot attribute a descendant inserted after that scope was lost", async () => {
  const wrapper = new FakeElement("div");
  const composer = new FakeElement("form", { "data-testid": "composer" }, [
    new FakeElement("textarea", { id: "prompt-textarea" }),
    new FakeElement("button", { "data-testid": "send-button" }),
    wrapper,
  ]);
  const f = imageObserverFixture(composer);
  const token = await f.start();
  wrapper.setAttribute("data-testid", "attachment-chip");
  wrapper.removeAttribute("data-testid");
  const a = new FakeElement("span", { role: "button", "aria-label": "Remove reference.jpg" });
  wrapper.append(a);
  const b = new FakeElement("button", { "aria-label": "Remove file 1: reference.jpg" });
  composer.append(b);
  expect(
    f.sample([
      { type: "attributes", attributeName: "data-testid", target: wrapper, oldValue: null },
      {
        type: "attributes",
        attributeName: "data-testid",
        target: wrapper,
        oldValue: "attachment-chip",
      },
      childRecord(wrapper, [a], []),
      childRecord(composer, [b], []),
    ]),
  ).toMatchObject({ composerId: token, invalidated: false });
});

test.each([
  ["reference.jpg", "ref…ence", true],
  ["reference.jpg", "…ence", true],
  ["reference.jpg", "ref…ence(1)", true],
  ["reference.jpg", "reference(1)…", true],
  ["image: reference.jpg", "image: ref…ence", true],
  ["file 1: reference.jpg", "file 1: ref…ence(2-1)", true],
  ["reference.jpg", "ref…bogus", false],
  ["reference.jpg", "…(1)", false],
  ["reference.jpg", "ref…webp", false],
  ["reference.jpg", "…", false],
] as const)(
  "extension-omitted truncation preserves source stem and ordinary-owner-only restriction (%s / %s)",
  async (original, truncated, allowed) => {
    const composer = new FakeElement("form", { "data-testid": "composer" }, [
      new FakeElement("textarea", { id: "prompt-textarea" }),
      new FakeElement("button", { "data-testid": "send-button" }),
    ]);
    const f = imageObserverFixture(composer);
    const token = await f.start(original);
    const a = new FakeElement("button", { "aria-label": "Remove " + original });
    composer.append(a);
    const initial = f.sample([childRecord(composer, [a], [])]);
    a.setAttribute("aria-label", "Remove " + truncated);
    const ordinary = f.sample([
      {
        type: "attributes",
        attributeName: "aria-label",
        target: a,
        oldValue: "Remove " + original,
      },
    ]);
    if (allowed) {
      expect(ordinary).toMatchObject({
        composerId: token,
        controlId: initial?.controlId,
        visibleRemovalNames: [truncated],
        ordinaryOnlyName: truncated,
        invalidated: false,
      });
      a.setAttribute("aria-label", "Remove " + original.replace(/\.jpg$/, ".webp"));
      expect(
        f.sample([
          {
            type: "attributes",
            attributeName: "aria-label",
            target: a,
            oldValue: "Remove " + truncated,
          },
        ]),
      ).toMatchObject({ invalidated: true });
    } else expect(ordinary).toMatchObject({ invalidated: true });
  },
);
