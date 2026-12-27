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

function fixture({
  activeDisabled = false,
  foreignDisabled = false,
  activeAttachment = true,
  foreignFileInput = false,
  activeName = filename,
  activeHidden = false,
  activeSendMounted = true,
  edit,
}: {
  activeDisabled?: boolean;
  foreignDisabled?: boolean;
  activeAttachment?: boolean;
  foreignFileInput?: boolean;
  activeName?: string;
  activeHidden?: boolean;
  activeSendMounted?: boolean;
  edit?: (active: FakeElement, foreign: FakeElement) => void;
}) {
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
  edit?.(form, foreign);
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
            opacity: node.hasAttribute("data-transparent") ? "0" : "1",
            display: node.hasAttribute("data-fixture-hidden") ? "none" : "block",
            visibility: node.hasAttribute("data-invisible") ? "hidden" : "visible",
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
  await Promise.all([assertion, vi.advanceTimersByTimeAsync(6_000)]);
}

test.each([
  ["unrelated disabled Send", { foreignDisabled: true }, true],
  ["active disabled Send", { activeDisabled: true }, false],
  ["hidden disabled Send", { activeDisabled: true, activeHidden: true }, false],
  ["hidden enabled Send", { activeHidden: true }, false],
  ["no active Send", { foreignDisabled: true, activeSendMounted: false }, true],
  ["foreign attachment", { activeAttachment: false }, false],
  ["foreign native input", { activeAttachment: false, foreignFileInput: true }, false],
  ["foreign filename text", { activeName: "different.jpg" }, false],
] as const)("attachment completion with %s", async (_case, options, shouldComplete) => {
  vi.useFakeTimers();
  vi.setSystemTime(0);
  await completeOrTimeout(fixture(options), shouldComplete);
});

test("the prompt itself cannot supply the missing name of an unrelated card", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeName: "different.jpg",
      edit: (form) => {
        form.children[0].append(new FakeElement("span", {}, [], filename));
      },
    }),
    false,
  );
});

test("a hidden editor in the first form cannot own completion", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (_, foreign) => {
        foreign.append(
          new FakeElement("textarea", { "data-id": "prompt-textarea", "data-invisible": "" }),
        );
      },
    }),
    false,
  );
});

test("an unrelated Send label cannot stand in for a hidden primary Send", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeHidden: true,
      edit: (form) => {
        form.append(new FakeElement("button", { "aria-label": "Send feedback" }));
      },
    }),
    false,
  );
});

test("a foreign textarea never outranks the identified prompt", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (_, foreign) => foreign.append(new FakeElement("textarea")),
    }),
    false,
  );
});
test.each(["chip", "input", "wrapped chip", "wrapped input"])(
  "includes an owned sibling %s beside a marked composer form",
  async (kind) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        activeAttachment: false,
        edit: (form) => {
          const parent = form.parentElement!;
          form.remove();
          const evidence = kind.endsWith("chip")
            ? chip()
            : new FakeInputElement([{ name: filename }]);
          parent.append(
            new FakeElement("div", {}, [
              form,
              kind.startsWith("wrapped") ? new FakeElement("div", {}, [evidence]) : evidence,
            ]),
          );
        },
      }),
      true,
    );
  },
);
test.each([false, true])("waits for a transparent Send (wrapper=%s)", async (wrapper) => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const button = form.querySelector('[data-testid="send-button"]')!;
        if (wrapper) {
          button.remove();
          form.append(new FakeElement("div", { "data-transparent": "" }, [button]));
        } else button.setAttribute("data-transparent", "");
      },
    }),
    false,
  );
});

test("retains the explicit wrapper around the editor form and sibling toolbar", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form) => {
        const parent = form.parentElement!;
        form.setAttribute("data-testid", "editor");
        form.remove();
        parent.append(
          new FakeElement("div", { "data-testid": "composer" }, [
            form,
            new FakeElement("div", { "data-testid": "composer-footer-actions" }),
            chip(),
          ]),
        );
      },
    }),
    true,
  );
});

test("a marked form keeps its composer's disabled sibling Send in scope", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeDisabled: true,
      edit: (form) => {
        const parent = form.parentElement!;
        const button = form.querySelector('[data-testid="send-button"]')!;
        button.remove();
        form.remove();
        parent.append(
          new FakeElement("div", { "data-testid": "unified-composer" }, [
            form,
            new FakeElement("div", { "data-testid": "composer-footer-actions" }, [button]),
          ]),
        );
      },
    }),
    false,
  );
});
test("a generic removal control can identify a filename in its own row", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form) => {
        form.append(
          new FakeElement("div", {}, [
            new FakeElement("span", {}, [], filename),
            new FakeElement("button", { "aria-label": "Remove file" }),
          ]),
        );
      },
    }),
    true,
  );
});
test("an inner composer-input wrapper does not hide the form's file card", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const editor = form.children[0];
        editor.remove();
        form.append(new FakeElement("div", { "data-testid": "composer-input" }, [editor]));
      },
    }),
    true,
  );
});
test("a toolbar beside the form blocks readiness before its Send is enabled", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeDisabled: true,
      edit: (form) => {
        const parent = form.parentElement!;
        const button = form.querySelector('[data-testid="send-button"]')!;
        button.remove();
        form.remove();
        parent.append(
          new FakeElement("div", {}, [
            form,
            new FakeElement("div", { "data-testid": "composer-footer-actions" }, [button]),
          ]),
        );
      },
    }),
    false,
  );
});
test.each(["card", "input"])(
  "allows a local %s before Send mounts in a form-less prompt",
  async (kind) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        edit: (form) => {
          const parent = form.parentElement!;
          form.remove();
          parent.append(
            new FakeElement("div", {}, [
              new FakeElement("textarea", { id: "prompt-textarea" }),
              kind === "card" ? chip() : new FakeInputElement([{ name: filename }]),
            ]),
          );
        },
      }),
      true,
    );
  },
);

test.each([true, false])(
  "an ambiguous sibling toolbar cannot prove Send is absent (nested=%s)",
  async (nested) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        activeDisabled: true,
        edit: (form, foreign) => {
          const parent = form.parentElement!;
          const button = form.querySelector('[data-testid="send-button"]')!;
          button.remove();
          form.remove();
          foreign.remove();
          const toolbar = new FakeElement("div", { "data-testid": "composer-footer-actions" }, [
            button,
          ]);
          parent.append(
            new FakeElement("main", {}, [
              new FakeElement(
                "div",
                {},
                nested
                  ? [form, new FakeElement("div", {}, [foreign, toolbar])]
                  : [foreign, form, toolbar],
              ),
            ]),
          );
        },
      }),
      false,
    );
  },
);

test("reads a local card beside a nested form-less editor before Send mounts", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        parent.append(
          new FakeElement("div", {}, [
            new FakeElement("div", {}, [new FakeElement("textarea", { id: "prompt-textarea" })]),
            chip(),
          ]),
        );
      },
    }),
    true,
  );
});

test.each([false, true])("respects external Send ownership (disabled=%s)", async (disabled) => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeSendMounted: false,
      edit: (form, foreign) => {
        form.setAttribute("id", "active");
        const button = Object.assign(
          new FakeElement("button", {
            "data-testid": "send-button",
            form: "active",
            ...(disabled ? { disabled: "" } : {}),
          }),
          { form },
        );
        form.parentElement!.append(button);
        Object.assign(form, { elements: [button] });
        foreign.append(new FakeElement("button", { "data-testid": "send-button", disabled: "" }));
      },
    }),
    !disabled,
  );
});
test("a native input assigned to another form cannot establish completion", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form, foreign) => {
        const input = Object.assign(new FakeInputElement([{ name: filename }]), { form: foreign });
        input.setAttribute("form", "other");
        form.append(input);
      },
    }),
    false,
  );
});

test("checks a disabled submit button linked from a sibling toolbar", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeSendMounted: false,
      edit: (form) => {
        const parent = form.parentElement!;
        const send = Object.assign(
          new FakeElement("button", { type: "submit", form: "active", disabled: "" }),
          { form },
        );
        form.setAttribute("id", "active");
        Object.assign(form, { elements: [send] });
        form.remove();
        parent.append(
          new FakeElement("div", {}, [
            form,
            new FakeElement("div", { "data-testid": "composer-toolbar" }, [send]),
          ]),
        );
      },
    }),
    false,
  );
});
test("an external input cannot complete while busy", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      activeSendMounted: false,
      edit: (form) => {
        const input = Object.assign(new FakeInputElement([{ name: filename }]), { form });
        form.setAttribute("id", "active");
        input.setAttribute("form", "active");
        input.setAttribute("aria-busy", "true");
        form.parentElement!.append(input);
        Object.assign(form, { elements: [input] });
      },
    }),
    false,
  );
});
test.each([true, false])(
  "a linked Send takes precedence over an ambiguous toolbar (marked=%s)",
  async (marked) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        activeSendMounted: false,
        edit: (form, foreign) => {
          const parent = form.parentElement!;
          const send = Object.assign(
            new FakeElement("button", { type: "submit", form: "active" }),
            {
              form,
            },
          );
          form.setAttribute("id", "active");
          Object.assign(form, { elements: [send] });
          form.remove();
          foreign.remove();
          const toolbar = new FakeElement("div", { "data-testid": "composer-toolbar" }, [
            new FakeElement("button", { "data-testid": "send-button", disabled: "" }),
          ]);
          parent.append(
            new FakeElement("div", {}, [
              marked ? new FakeElement("div", { "data-testid": "composer" }, [form]) : form,
              foreign,
              toolbar,
              send,
            ]),
          );
        },
      }),
      true,
    );
  },
);
test.each([true, false])(
  "checks sibling Send in a single-form layout (disabled=%s)",
  async (disabled) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        activeDisabled: disabled,
        edit: (form) => {
          const parent = form.parentElement!;
          const button = form.querySelector('[data-testid="send-button"]')!;
          button.remove();
          form.remove();
          const toolbar = new FakeElement(
            "div",
            disabled ? {} : { "data-testid": "composer-footer-actions" },
            [button],
          );
          parent.append(
            new FakeElement("div", {}, [
              form,
              toolbar,
              new FakeElement("span", { role: "status" }),
            ]),
          );
        },
      }),
      !disabled,
    );
  },
);
test.each([true, false])(
  "keeps status and help text separate from the active form (sibling Send=%s)",
  async (sibling) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        edit: (form) => {
          const parent = form.parentElement!;
          const button = form.querySelector('[data-testid="send-button"]')!;
          const other = new FakeElement("div", {}, [], "Help");
          const status = new FakeElement("span", { role: "status", "aria-busy": "true" });
          form.remove();
          if (sibling) button.remove();
          parent.append(
            new FakeElement(
              "div",
              {},
              sibling
                ? [form, new FakeElement("div", {}, [button]), other, status]
                : [form, status],
            ),
          );
        },
      }),
      true,
    );
  },
);
test("a disabled sibling Send identified by aria-label still blocks completion", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeSendMounted: false,
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        parent.append(
          new FakeElement("div", {}, [
            form,
            new FakeElement("button", { "aria-label": "Send", disabled: "" }),
          ]),
        );
      },
    }),
    false,
  );
});
test("a busy input explicitly assigned to a foreign form does not block the active form", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form, foreign) => {
        const input = Object.assign(new FakeInputElement([{ name: "other.jpg" }]), {
          form: foreign,
        });
        input.setAttribute("aria-busy", "true");
        input.setAttribute("form", "other");
        const parent = form.parentElement!;
        form.remove();
        parent.append(new FakeElement("div", {}, [form, input]));
      },
    }),
    true,
  );
});

test.each([true, false, "section"] as const)(
  "waits for a disabled sibling toolbar beyond an editor wrapper (marked=%s)",
  async (marked) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        activeDisabled: true,
        edit: (form) => {
          const parent = form.parentElement!;
          const button = form.querySelector('[data-testid="send-button"]')!;
          button.remove();
          form.remove();
          parent.append(
            new FakeElement("div", {}, [
              new FakeElement(
                marked === "section" ? "section" : "div",
                marked === true ? { "data-testid": "composer" } : {},
                [form],
              ),
              new FakeElement("div", {}, [button]),
            ]),
          );
        },
      }),
      false,
    );
  },
);
test.each(["help", "busy"])("waiting for Send observes the owning wrapper (%s)", async (kind) => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeDisabled: kind === "help",
      edit: (form) => {
        const parent = form.parentElement!;
        const button = form.querySelector('[data-testid="send-button"]')!;
        button.remove();
        form.remove();
        const inner =
          kind === "help"
            ? new FakeElement("div", {}, [form, new FakeElement("span", {}, [], "Help")])
            : form;
        parent.append(
          new FakeElement("div", kind === "busy" ? { "aria-busy": "true" } : {}, [
            inner,
            new FakeElement("div", {}, [button]),
          ]),
        );
      },
    }),
    false,
  );
});
test.each(["testid", "label"])("accepts a sibling file card with %s evidence", async (mode) => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        const card =
          mode === "testid"
            ? new FakeElement("div", { "data-testid": "file-card" }, [], filename)
            : new FakeElement("div", {}, [
                new FakeElement("span", {}, [], filename),
                new FakeElement("button", { "aria-label": "Remove file" }),
              ]);
        parent.append(new FakeElement("div", {}, [form, card]));
      },
    }),
    true,
  );
});
test("an empty image input does not hide the outer selected document", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form) => {
        const parent = form.parentElement!;
        form.append(new FakeInputElement([]));
        form.remove();
        parent.append(
          new FakeElement("div", {}, [
            new FakeElement("div", {}, [form]),
            new FakeInputElement([{ name: filename }]),
          ]),
        );
      },
    }),
    true,
  );
});
test("a replacement Send cannot mask the hidden first primary Send", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeHidden: true,
      edit: (form) => {
        form.append(new FakeElement("button", { "data-testid": "send-button" }));
      },
    }),
    false,
  );
});
test.each(["progress", "role", "uploading", "loading", "pending", "busy"])(
  "waits for a standalone upload indicator beside Send (%s)",
  async (kind) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        edit: (form) => {
          const parent = form.parentElement!;
          const button = form.querySelector('[data-testid="send-button"]')!;
          button.remove();
          form.remove();
          const pending =
            kind === "progress"
              ? new FakeElement("progress")
              : new FakeElement(
                  "div",
                  kind === "role"
                    ? { role: "progressbar" }
                    : kind === "busy"
                      ? { "aria-label": "Uploading attachment", "aria-busy": "true" }
                      : { "aria-label": "Uploading attachment", "data-state": kind },
                );
          parent.append(new FakeElement("div", {}, [form, button, pending]));
        },
      }),
      false,
    );
  },
);
test("a disabled earlier linked Send cannot be masked by a local replacement", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form, foreign) => {
        const first = Object.assign(
          new FakeElement("button", { "data-testid": "send-button", form: "active", disabled: "" }),
          { form },
        );
        foreign.append(first);
        form.setAttribute("id", "active");
        Object.assign(form, { elements: [first] });
      },
    }),
    false,
  );
});
test("the marked ChatGPT editor outranks a secondary prompt textarea", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form, foreign) => {
        form.children[0].remove();
        form.setAttribute("data-chatgpt-composer", "");
        form.append(new FakeElement("div", { contenteditable: "true", role: "textbox" }));
        foreign.append(new FakeElement("textarea", { name: "prompt-textarea" }));
      },
    }),
    false,
  );
});

test.each([
  "data-turn-key",
  "data-testid",
  "data-content-search-unit-key",
  "data-chatgpt-search-unit-key",
])("never reads evidence from a neighboring history turn (%s)", async (attribute) => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        const turn = new FakeElement("div", { [attribute]: "conversation-turn-4" }, [chip()]);
        parent.append(new FakeElement("div", {}, [form, new FakeElement("section", {}, [turn])]));
      },
    }),
    false,
  );
});

test("the marked composer's sibling Send toolbar can report an active upload", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const parent = form.parentElement!;
        const send = form.querySelector('[data-testid="send-button"]')!;
        send.remove();
        form.remove();
        const composer = new FakeElement("div", { "data-testid": "composer" }, [form]);
        const toolbar = new FakeElement(
          "div",
          { "data-testid": "composer-toolbar", "aria-busy": "true" },
          [send],
        );
        parent.append(new FakeElement("div", {}, [composer, toolbar]));
      },
    }),
    false,
  );
});

test("a toolbar belonging to another form cannot contribute a filename", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form, foreign) => {
        const parent = form.parentElement!;
        const other = Object.assign(
          new FakeElement("button", { "data-testid": "send-button", form: "other" }),
          { form: foreign },
        );
        const toolbar = new FakeElement("div", { "data-testid": "composer-toolbar" }, [
          other,
          chip(),
        ]);
        form.remove();
        parent.append(new FakeElement("div", {}, [form, toolbar]));
      },
    }),
    false,
  );
});

test.each(["loading", "pending", "busy"])(
  "honors nested %s on the sibling Send toolbar",
  async (state) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        edit: (form) => {
          const parent = form.parentElement!;
          const send = form.querySelector('[data-testid="send-button"]')!;
          send.remove();
          form.remove();
          const progress = new FakeElement(
            "div",
            state === "busy" ? { "aria-busy": "true" } : { "data-state": state },
          );
          const toolbar = new FakeElement("div", { "data-testid": "composer-toolbar" }, [
            send,
            progress,
          ]);
          parent.append(
            new FakeElement("div", {}, [
              new FakeElement("div", { "data-testid": "composer" }, [form]),
              toolbar,
            ]),
          );
        },
      }),
      false,
    );
  },
);

test("outer composer tray is in scope when the inner editor body is also marked", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeAttachment: false,
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        const inner = new FakeElement("div", { "data-testid": "composer-body" }, [form]);
        parent.append(new FakeElement("div", { "data-testid": "composer" }, [inner, chip()]));
      },
    }),
    true,
  );
});
test("an unrelated busy ancestor cannot block a self-contained composer", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        parent.append(new FakeElement("div", { "aria-busy": "true" }, [form]));
      },
    }),
    true,
  );
});

test("a shared inner layout cannot imply an absent Send above that layout", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      activeDisabled: true,
      edit: (form, foreign) => {
        const parent = form.parentElement!;
        const send = form.querySelector('[data-testid="send-button"]')!;
        send.remove();
        form.remove();
        foreign.remove();
        parent.append(
          new FakeElement("div", {}, [new FakeElement("div", {}, [form, foreign]), send]),
        );
      },
    }),
    false,
  );
});
test("unrelated progress outside a marked composer cannot delay an owned Send", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        parent.append(
          new FakeElement("div", {}, [
            new FakeElement("div", { "data-testid": "composer" }, [form]),
            new FakeElement("progress"),
          ]),
        );
      },
    }),
    true,
  );
});

test.each([false, true])(
  "waits on a busy toolbar with an explicitly linked submit (marked=%s)",
  async (marked) => {
    vi.useFakeTimers();
    await completeOrTimeout(
      fixture({
        activeSendMounted: false,
        edit: (form) => {
          const parent = form.parentElement!;
          const send = Object.assign(
            new FakeElement("button", { type: "submit", form: "active", "aria-label": "送信" }),
            { form },
          );
          form.setAttribute("id", "active");
          Object.assign(form, { elements: [send] });
          form.remove();
          const composer = marked
            ? new FakeElement("div", { "data-testid": "composer" }, [form])
            : form;
          parent.append(
            new FakeElement("div", {}, [
              composer,
              new FakeElement("div", { "aria-busy": "true" }, [send]),
            ]),
          );
        },
      }),
      false,
    );
  },
);

test("a sole unmarked form keeps its immediate wrapper's upload state", async () => {
  vi.useFakeTimers();
  await completeOrTimeout(
    fixture({
      edit: (form) => {
        const parent = form.parentElement!;
        form.remove();
        const controls = [...form.children];
        for (const control of controls) control.remove();
        parent.append(
          new FakeElement("div", { "aria-busy": "true" }, [new FakeElement("form", {}, controls)]),
        );
      },
    }),
    false,
  );
});
