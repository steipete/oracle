import vm from "node:vm";
import { describe, expect, test, vi } from "vitest";
import {
  archiveChatGptConversation,
  identifyCreatedConversation,
  readCreatedConversation,
  buildArchiveConversationExpressionForTest,
  isProjectChatgptUrl,
  isTemporaryChatgptUrl,
  resolveBrowserArchiveDecision,
} from "../../src/browser/actions/archiveConversation.js";

import { FakeDocument, FakeElement } from "./domFixture.js";
import {
  buildArchiveDispatchExpression,
  buildInstallCompletionAnnouncementExpression,
} from "../../src/browser/actions/completionAnnouncement.js";

const createdConversation = { path: "https://chatgpt.com/c/current", messageId: "initial-user" };

type Case =
  | "title"
  | "title-return"
  | "title-draft"
  | "title-interrupted"
  | "duplicate-title"
  | "visible-suffix"
  | "navigate"
  | "homepage-only"
  | "localized-undo"
  | "other-chat"
  | "other-message"
  | "other-menu"
  | "unarchive"
  | "both"
  | "page-restore"
  | "restore-notice"
  | "failed-notice"
  | "removed-notice"
  | "restore-menu"
  | "still-offers-archive"
  | "stale"
  | "toast"
  | "switch-before-item"
  | "switch-before-confirm"
  | "switch-after-item"
  | "confirmed"
  | "no-menu"
  | "reopen";

async function runArchiveMenuFixture(headerLabel?: string, scenario: Case = "navigate") {
  const clicks: string[] = [];
  const returns: string[] = [];
  let interrupt: (() => void) | undefined;
  const location = {
    replace(path: string) {
      returns.push(path);
    },
    href: scenario === "other-chat" ? "https://chatgpt.com/c/other" : createdConversation.path,
  };
  class Element extends FakeElement {
    onClick?: () => void;
    get id() {
      return this.getAttribute("id");
    }
    override getBoundingClientRect() {
      return { top: 8, right: 1314, left: 1284, width: 30, height: 30 };
    }
    dispatchEvent(event: Event) {
      if (event.type === "click") {
        clicks.push(this.textContent);
        this.onClick?.();
      }
      return true;
    }
  }
  const header = new Element("button", { id: "actions", "aria-controls": "menu" }, [], headerLabel);
  const titleMenu =
    scenario.startsWith("title") || scenario === "duplicate-title" || scenario === "visible-suffix";
  if (titleMenu) {
    header.setAttribute("data-chat-title-menu", "");
    header.setAttribute("aria-haspopup", "menu");
    header.getBoundingClientRect = () => ({
      top: 8,
      left: 356,
      right: 516,
      width: 160,
      height: 30,
    });
  }
  const sidebar = new Element(
    "button",
    { "data-chat-title-menu": "", "aria-haspopup": "menu" },
    [],
    "More",
  );
  const user = new Element("div", {
    "data-message-author-role": "user",
    "data-message-id": scenario === "other-message" ? "foreign" : createdConversation.messageId,
  });
  const document = new FakeDocument([
    new Element("aside", {}, [sidebar]),
    new Element("button", {}, [], "Add files and more"),
    new Element(
      "header",
      {},
      headerLabel
        ? [
            header,
            ...(scenario === "duplicate-title"
              ? [new Element("button", { "data-chat-title-menu": "", "aria-haspopup": "menu" })]
              : []),
          ]
        : [],
    ),
    user,
  ]);
  const showNotice = (text: string) =>
    document.body.append(new Element("div", { role: "status" }, [], text));
  if (scenario === "stale") showNotice("Chat archived");
  const switchChat = () => {
    location.href = "https://chatgpt.com/c/other";
  };
  let attempted = false;
  header.onClick = () => {
    if (scenario === "switch-before-item") switchChat();
    if (scenario === "no-menu") {
      document.body.append(new Element("button", {}, [], "Archive"));
      return;
    }
    if (attempted && scenario === "page-restore") return;
    const item = new Element(
      "div",
      { role: "menuitem" },
      [],
      attempted && scenario === "reopen"
        ? "Unarchive"
        : attempted && scenario === "restore-menu"
          ? "Restore chat history"
          : "Archive",
    );
    if (titleMenu)
      item.append(
        new FakeElement("span", { "aria-hidden": String(scenario !== "visible-suffix") }, [], "A"),
      );
    const menu = new Element(
      "div",
      {
        role: "menu",
        id: scenario === "other-menu" ? "foreign" : "menu",
        "aria-labelledby": "actions",
      },
      [item],
    );
    if (attempted && scenario === "still-offers-archive")
      menu.append(new Element("button", { role: "menuitem" }, [], "Unarchive"));
    document.body.append(menu);
    item.onClick = () => {
      attempted = true;
      menu.remove();
      if (scenario.startsWith("title-")) {
        location.href = "https://chatgpt.com/";
        user.remove();
        if (scenario === "title-interrupted") interrupt?.();
        document.body.append(
          new Element("main", {}, [
            new Element("form", {}, [
              new Element(
                "div",
                { contenteditable: "true", role: "textbox" },
                [],
                scenario === "title-draft" ? "unsent" : "",
              ),
            ]),
          ]),
        );
      }
      if (scenario === "navigate" || scenario === "homepage-only")
        location.href = "https://chatgpt.com/";
      if (scenario === "navigate" || scenario === "title") showNotice("Chat archived");
      if (scenario === "localized-undo") {
        location.href = "https://chatgpt.com/";
        document.body.append(
          new Element(
            "div",
            { role: "status" },
            [new Element("button", {}, [], "元に戻す")],
            "チャットをアーカイブしました。",
          ),
        );
      }
      if (scenario === "switch-after-item") switchChat();
      if (scenario === "page-restore")
        document.body.append(new Element("button", {}, [], "Restore"));
      if (scenario === "unarchive" || scenario === "both") showNotice("Chat unarchived");
      if (scenario === "restore-notice") showNotice("Przywrócono czat z archiwum");
      if (scenario === "failed-notice") showNotice("Chat could not be archived");
      if (scenario === "removed-notice") showNotice("Chat removed from archived chats");
      if (scenario === "toast" || scenario === "both") showNotice("Chat archived");
      if (scenario === "confirmed" || scenario === "switch-before-confirm") {
        const confirm = new Element("button", {}, [], "Archive conversation");
        confirm.onClick = () => showNotice("Chat archived");
        document.body.append(new Element("div", { role: "dialog" }, [confirm]));
        if (scenario === "switch-before-confirm") switchChat();
      }
    };
  };
  let now = 0;
  const result = await vm.runInNewContext(
    buildArchiveConversationExpressionForTest(createdConversation),
    {
      document: Object.assign(document, {
        dispatchEvent: () => true,
        addEventListener: (type: string, callback: (event: object) => void) => {
          if (type === "input") interrupt = () => callback({ isTrusted: true });
        },
      }),
      AbortController,
      location,
      URL,
      Date: { now: () => now },
      window: { innerWidth: 1366 },
      HTMLElement: Element,
      MouseEvent: Event,
      KeyboardEvent: Event,
      getComputedStyle: () => ({ visibility: "visible", display: "block" }),
      setTimeout: (callback: () => void, ms: number) => {
        now += ms;
        callback();
      },
    },
  );
  return { result, clicks, returns };
}

describe("archive menu ownership", () => {
  test.each(["Chat actions", "More"])("archives through the header %s control", async (label) => {
    const { result, clicks } = await runArchiveMenuFixture(label);
    expect(result.status).toBe("archived");
    expect(clicks).toEqual([label, "Archive"]);
  });
  test("archives from the chat title menu with an aria-hidden shortcut", async () => {
    const { clicks, result } = await runArchiveMenuFixture("Oracle test", "title");
    expect(clicks).toEqual(["Oracle test", "ArchiveA"]);
    expect(result.status).toBe("archived");
  });
  test.each(["duplicate-title", "visible-suffix"] as const)("rejects %s", async (scenario) => {
    const { result, clicks } = await runArchiveMenuFixture("Oracle test", scenario);
    expect(result.status).toBe("skipped");
    expect(clicks).toEqual(scenario === "duplicate-title" ? [] : ["Oracle test"]);
  });
  test.each(["title-return", "title-draft", "title-interrupted"] as const)(
    "only rechecks the original chat after an unattended return home (%s)",
    async (scenario) => {
      const { result, returns } = await runArchiveMenuFixture("Oracle test", scenario);
      const recheck = scenario === "title-return";
      expect(returns).toEqual(recheck ? [createdConversation.path] : []);
      expect(result.status).toBe(recheck ? "checking" : "skipped");
    },
  );
  test("does not open composer or sidebar menus when the header control is absent", async () => {
    const { result, clicks } = await runArchiveMenuFixture();
    expect(result).toMatchObject({ status: "skipped", reason: "conversation-menu-not-found" });
    expect(clicks).toEqual([]);
  });
  test.each([
    "other-chat",
    "other-message",
    "other-menu",
    "switch-before-item",
    "no-menu",
  ] as const)("never clicks Archive for %s", async (scenario) => {
    const { result, clicks } = await runArchiveMenuFixture("More", scenario);
    expect(result.status).toBe("skipped");
    expect(clicks).toEqual(["other-chat", "other-message"].includes(scenario) ? [] : ["More"]);
  });
  test.each(["switch-before-confirm", "switch-after-item"] as const)(
    "stops after a navigation to another chat (%s)",
    async (scenario) => {
      const { result, clicks } = await runArchiveMenuFixture("Chat actions", scenario);
      expect(result.status).toBe("skipped");
      expect(clicks).toEqual(["Chat actions", "Archive"]);
    },
  );
  test.each([
    "unarchive",
    "page-restore",
    "stale",
    "restore-notice",
    "homepage-only",
    "failed-notice",
    "removed-notice",
    "restore-menu",
    "still-offers-archive",
  ] as const)("rejects unrelated confirmation from %s", async (scenario) => {
    const { result } = await runArchiveMenuFixture("More", scenario);
    expect(result).toMatchObject({ status: "skipped", reason: "archive-not-confirmed" });
  });
  test.each(["toast", "both", "confirmed", "reopen", "localized-undo"] as const)(
    "confirms archiving via %s",
    async (scenario) => {
      const { result, clicks } = await runArchiveMenuFixture("Chat actions", scenario);
      expect(result.status).toBe("archived");
      expect(clicks.slice(0, 2)).toEqual(["Chat actions", "Archive"]);
      if (scenario === "confirmed") expect(clicks[2]).toBe("Archive conversation");
    },
  );
});

describe("new conversation evidence", () => {
  const pendingChat = "https://chatgpt.com/c/local-chatgpt%3A11111111-1111-4111-8111-111111111111";
  test.each([
    "click",
    "keydown",
    "no-send",
    "existing-chat",
    "local-chat",
    "malformed-local",
    "manual",
    "late-id",
    "legacy",
    "literal",
  ] as const)(
    "binds only a new first user message observed during submission (%s)",
    async (scenario) => {
      const document = new FakeDocument([]);
      const location = new URL("https://chatgpt.com/");
      let notify = () => {};
      class MutationObserver {
        constructor(callback: () => void) {
          notify = callback;
        }
        observe() {}
        disconnect() {}
      }
      const events = new Map<string, (event: unknown) => void>();
      const page = vm.createContext({
        document: Object.assign(document, {
          addEventListener: (name: string, cb: (event: unknown) => void) => events.set(name, cb),
        }),
        window: {},
        location,
        MutationObserver,
        AbortSignal,
      });
      const runtime = {
        evaluate: async ({ expression }: { expression: string }) => ({
          result: { value: vm.runInContext(expression, page) },
        }),
      };
      vm.runInContext(buildInstallCompletionAnnouncementExpression(0, "current-run"), page);
      if (scenario !== "manual")
        vm.runInContext(buildArchiveDispatchExpression("current-run", true), page);
      if (scenario === "keydown") {
        events.get("keydown")?.({
          type: "keydown",
          isTrusted: true,
          key: "Enter",
          target: new FakeElement("div", { id: "prompt-textarea" }),
        });
      } else if (scenario !== "no-send") {
        events.get("click")?.({
          type: "click",
          isTrusted: true,
          target: new FakeElement("button", { "data-testid": "send-button" }),
        });
      }
      vm.runInContext(buildArchiveDispatchExpression("current-run", false), page);
      if (scenario === "local-chat" || scenario === "malformed-local") {
        location.href = scenario === "local-chat" ? pendingChat : pendingChat + "-extra";
        notify();
      }
      if (scenario === "existing-chat") {
        location.href = createdConversation.path;
        document.body.append(new FakeElement("button", { "data-testid": "stop-button" }));
      }
      const user = new FakeElement(
        "div",
        { "data-message-author-role": "user" },
        scenario === "legacy"
          ? []
          : [
              new FakeElement("div", { "data-testid": "file-attachment" }, [], "summary.txt"),
              new FakeElement(
                "div",
                { class: "user-message-bubble-color" },
                [],
                scenario === "literal" ? "You said: Sent prompt" : "Sent prompt",
              ),
            ],
        scenario === "legacy" ? "You said:\nSent prompt" : "",
      );
      document.body.append(user);
      notify();
      // An existing chat can reuse the same element and text. Its ID cannot prove ownership.
      if (scenario === "late-id") location.href = createdConversation.path;
      user.setAttribute("data-message-id", "initial-user");
      notify();
      location.href = createdConversation.path;
      const read = (run = "current-run") =>
        readCreatedConversation(runtime as never, run, "https://chatgpt.com/", "Sent prompt");
      expect(await read()).toEqual(
        ["click", "keydown", "legacy", "local-chat"].includes(scenario)
          ? createdConversation
          : undefined,
      );
      expect(await read("another-run")).toBeUndefined();
      user.setAttribute("data-message-id", "different-user");
      location.href = "https://chatgpt.com/c/another";
      notify();
      expect(await read()).toBeUndefined();
    },
  );
  const submitted = {
    text: "Sent prompt",
    url: createdConversation.path,
    messageId: createdConversation.messageId,
  };
  test("binds the first newly submitted message, including rendered Markdown", () => {
    expect(
      identifyCreatedConversation("https://chatgpt.com/", "First\n\nSecond", {
        ...submitted,
        text: "First\nSecond",
      }),
    ).toEqual(createdConversation);
    expect(
      identifyCreatedConversation("https://chatgpt.com/", "**Sent prompt**", submitted),
    ).toEqual(createdConversation);
  });
  test("rejects existing conversations, missing routes and unrelated submissions", () => {
    expect(
      identifyCreatedConversation(createdConversation.path, submitted.text, submitted),
    ).toBeUndefined();
    expect(identifyCreatedConversation(null, submitted.text, submitted)).toBeUndefined();
    expect(
      identifyCreatedConversation("https://chatgpt.com/", "Other prompt", submitted),
    ).toBeUndefined();
  });
  test.each(["https://chatgpt.com/", "https://chatgpt.com/c/WEB:temp", pendingChat])(
    "pins the original message when the durable URL arrives after %s",
    async (url) => {
      const owner = identifyCreatedConversation("https://chatgpt.com/", submitted.text, {
        ...submitted,
        url,
      });
      expect(owner).toEqual({ path: undefined, messageId: createdConversation.messageId });
      const evaluate = vi.fn().mockResolvedValue({
        result: { value: { status: "skipped", reason: "conversation-not-owned" } },
      });
      await archiveChatGptConversation({ evaluate } as never, vi.fn() as never, {
        mode: "auto",
        conversationUrl: createdConversation.path,
        createdConversation: owner,
      });
      expect(evaluate).toHaveBeenCalledWith(
        expect.objectContaining({
          expression: buildArchiveConversationExpressionForTest(createdConversation),
        }),
      );
    },
  );
  test.each([undefined, { ...createdConversation, path: "https://chatgpt.com/c/other" }])(
    "even always needs matching ownership %j",
    async (owner) => {
      const runtime = { evaluate: vi.fn() };
      expect(
        await archiveChatGptConversation(runtime as never, vi.fn() as never, {
          mode: "always",
          conversationUrl: createdConversation.path,
          createdConversation: owner,
        }),
      ).toMatchObject({ archived: false, attempted: false, reason: "conversation-not-owned" });
      expect(runtime.evaluate).not.toHaveBeenCalled();
    },
  );
});

describe("browser conversation archive policy", () => {
  test("archives successful non-project one-shots in auto mode", () => {
    expect(
      resolveBrowserArchiveDecision({
        mode: "auto",
        chatgptUrl: "https://chatgpt.com/",
        conversationUrl: "https://chatgpt.com/c/abc",
        researchMode: "off",
        followUpCount: 0,
      }),
    ).toMatchObject({
      mode: "auto",
      shouldArchive: true,
      reason: "successful-one-shot",
    });
  });

  test("does not auto-archive project, Temporary Chat, Deep Research, multi-turn, or missing-url runs", () => {
    expect(
      resolveBrowserArchiveDecision({
        mode: "auto",
        chatgptUrl: "https://chatgpt.com/g/g-p-demo/project",
        conversationUrl: "https://chatgpt.com/c/abc",
      }),
    ).toMatchObject({ shouldArchive: false, reason: "project-conversation" });
    expect(
      resolveBrowserArchiveDecision({
        mode: "auto",
        chatgptUrl: "https://chatgpt.com/",
        conversationUrl: "https://chatgpt.com/g/g-p-demo/project/c/abc",
      }),
    ).toMatchObject({ shouldArchive: false, reason: "project-conversation" });
    expect(
      resolveBrowserArchiveDecision({
        mode: "auto",
        chatgptUrl: "https://chatgpt.com/?temporary-chat=true",
        conversationUrl: "https://chatgpt.com/?temporary-chat=true",
      }),
    ).toMatchObject({ shouldArchive: false, reason: "temporary-chat" });
    expect(
      resolveBrowserArchiveDecision({
        mode: "auto",
        conversationUrl: "https://chatgpt.com/c/abc",
        researchMode: "deep",
      }),
    ).toMatchObject({ shouldArchive: false, reason: "deep-research" });
    expect(
      resolveBrowserArchiveDecision({
        mode: "auto",
        conversationUrl: "https://chatgpt.com/c/abc",
        followUpCount: 1,
      }),
    ).toMatchObject({ shouldArchive: false, reason: "multi-turn" });
    expect(resolveBrowserArchiveDecision({ mode: "auto" })).toMatchObject({
      shouldArchive: false,
      reason: "missing-conversation-url",
    });
  });

  test("honors explicit always and never modes", () => {
    expect(resolveBrowserArchiveDecision({ mode: "never", conversationUrl: "x" })).toMatchObject({
      shouldArchive: false,
      reason: "disabled",
    });
    expect(
      resolveBrowserArchiveDecision({
        mode: "always",
        chatgptUrl: "https://chatgpt.com/g/g-p-demo/project",
        conversationUrl: "https://chatgpt.com/c/abc",
        researchMode: "deep",
        followUpCount: 2,
      }),
    ).toMatchObject({ shouldArchive: true, reason: "forced" });
  });

  test("detects ChatGPT project URLs", () => {
    expect(isProjectChatgptUrl("https://chatgpt.com/g/g-p-demo/project")).toBe(true);
    expect(isProjectChatgptUrl("https://chatgpt.com/g/g-p-demo/project?model=gpt-5")).toBe(true);
    expect(isProjectChatgptUrl("https://chatgpt.com/c/abc")).toBe(false);
  });

  test("detects ChatGPT temporary chat URLs", () => {
    expect(isTemporaryChatgptUrl("https://chatgpt.com/?temporary-chat=true")).toBe(true);
    expect(isTemporaryChatgptUrl("https://chatgpt.com/?temporary-chat=false")).toBe(false);
    expect(isTemporaryChatgptUrl("https://chatgpt.com/c/abc")).toBe(false);
  });
});

describe("archiveChatGptConversation", () => {
  test.each(["same", "different-route", "different-message", "hidden", "unrelated", "restore"])(
    "checks Unarchive in the original chat composer after the title menu redirects (%s)",
    async (scenario) => {
      const user = new FakeElement("div", {
        "data-message-author-role": "user",
        "data-message-id":
          scenario === "different-message" ? "other" : createdConversation.messageId,
      });
      const button = Object.assign(
        new FakeElement("button", {}, [], scenario === "restore" ? "Restore" : "Unarchive"),
        {
          getClientRects: () => (scenario === "hidden" ? [] : [{}]),
        },
      );
      const composer = new FakeElement(
        "div",
        scenario === "unrelated" ? {} : { "data-thread-composer-backdrop": "" },
        [button],
      );
      const document = new FakeDocument([new FakeElement("main", {}, [user, composer])]);
      const evaluate = vi
        .fn()
        .mockResolvedValueOnce({ result: { value: { status: "checking" } } })
        .mockImplementationOnce(async ({ expression }: { expression: string }) => ({
          result: {
            value: vm.runInNewContext(expression, {
              URL,
              document,
              getComputedStyle: () => ({ visibility: "visible" }),
              location: {
                href:
                  scenario === "different-route"
                    ? "https://chatgpt.com/c/other"
                    : createdConversation.path,
              },
            }),
          },
        }))
        .mockResolvedValue({ result: { value: "other" } });
      const result = await archiveChatGptConversation({ evaluate } as never, vi.fn() as never, {
        createdConversation,
        conversationUrl: createdConversation.path,
        mode: "auto",
      });
      expect(result.archived).toBe(scenario === "same");
      if (!result.archived) expect(result.reason).toBe("archive-not-confirmed");
    },
  );
  test("returns archived result when the DOM action succeeds", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { status: "archived", conversationUrl: "https://chatgpt.com/c/abc" } },
      }),
    };
    const logger = vi.fn();

    await expect(
      archiveChatGptConversation(runtime as never, logger as never, {
        createdConversation: { ...createdConversation, path: "https://chatgpt.com/c/abc" },
        mode: "auto",
        conversationUrl: "https://chatgpt.com/c/abc",
      }),
    ).resolves.toMatchObject({
      mode: "auto",
      attempted: true,
      archived: true,
      conversationUrl: "https://chatgpt.com/c/abc",
    });
    expect(runtime.evaluate).toHaveBeenCalledWith(
      expect.objectContaining({ awaitPromise: true, returnByValue: true }),
    );
  });

  test("returns a non-archived result when the DOM action is not confirmed", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: {
          value: {
            status: "skipped",
            reason: "archive-not-confirmed",
            conversationUrl: "https://chatgpt.com/c/abc",
          },
        },
      }),
    };

    await expect(
      archiveChatGptConversation(runtime as never, vi.fn() as never, {
        createdConversation: { ...createdConversation, path: "https://chatgpt.com/c/abc" },
        mode: "always",
        conversationUrl: "https://chatgpt.com/c/abc",
      }),
    ).resolves.toMatchObject({
      mode: "always",
      attempted: true,
      archived: false,
      reason: "archive-not-confirmed",
      conversationUrl: "https://chatgpt.com/c/abc",
    });
  });

  test("keeps the archive expression scoped to Archive actions", () => {
    const expression = buildArchiveConversationExpressionForTest(createdConversation);
    expect(expression).toContain("findConversationMenuButton");
    expect(expression).toContain("visibleMenuCandidates");
    expect(expression).toContain("findArchiveMenuItem");
    expect(expression).toContain("findArchiveConfirmationButton");
    expect(expression).toContain("hasUnarchiveMenuItem");
    expect(expression).toContain("PointerEvent");
    expect(expression).toContain("waitForArchiveConfirmation");
    expect(expression).toContain("archive-not-confirmed");
    expect(expression).toContain("archive");
    expect(expression).not.toContain("delete");
  });

  test("recognizes Japanese ChatGPT archive controls", () => {
    const expression = buildArchiveConversationExpressionForTest(createdConversation);
    expect(expression).toContain("その他");
    expect(expression).toContain("会話オプション");
    expect(expression).toContain("アーカイブ");
    expect(expression).toContain("アーカイブを解除");
    expect(expression).toContain("アーカイブしました");
  });
});

// Every locale label this matcher relies on, one line per literal, checked against the
// SPECIFIC matcher function that consumes it (not the whole serialized expression) — a
// global `expression.toContain(label)` would still pass if a label were deleted from one
// matcher while an identical label happened to survive in a sibling matcher, since several
// of these labels (e.g. "archive", "アーカイブ") are deliberately repeated across matchers.
// Labels are matched as quoted literals (`'label'`), not bare substrings: "アーカイブ" is
// itself a substring of "アーカイブする", so a bare check would stay green even after the
// standalone "アーカイブ" literal is deleted, as long as "アーカイブする" still exists.
// A future PR that silently drops or renames a label now fails here instead of only
// showing up as a live-account regression report — see docs/browser-mode.md's "self check"
// ask and the localized-controls history in #407/#405.
describe("archive expression locale label inventory", () => {
  const expression = buildArchiveConversationExpressionForTest(createdConversation);
  const quoted = (label: string) => `'${label}'`;

  // Slice out one matcher function's own source, bounded by the next function's start,
  // so an assertion against the slice can only be satisfied by that matcher's own labels.
  const matcherSlice = (startMarker: string, endMarker: string): string => {
    const start = expression.indexOf(startMarker);
    if (start === -1) {
      throw new Error(`matcher start marker not found in expression: ${startMarker}`);
    }
    const end = expression.indexOf(endMarker, start + startMarker.length);
    if (end === -1) {
      throw new Error(`matcher end marker not found in expression: ${endMarker}`);
    }
    return expression.slice(start, end);
  };

  const menuButtonSlice = matcherSlice("findConversationMenuButton", "visibleMenuCandidates");
  const archiveItemSlice = matcherSlice("findArchiveMenuItem", "findArchiveConfirmationButton");
  const confirmButtonSlice = matcherSlice("findArchiveConfirmationButton", "hasUnarchiveMenuItem");
  const unarchiveMenuSlice = matcherSlice("hasUnarchiveMenuItem", "hasArchiveConfirmation");
  const confirmationToastSlice = matcherSlice(
    "hasArchiveConfirmation",
    "waitForArchiveConfirmation",
  );

  test("conversation menu ('more options') labels are present", () => {
    for (const label of [
      "more",
      "chat actions",
      "conversation options",
      "open menu",
      "więcej",
      "opcje",
      "その他",
      "会話オプション",
    ]) {
      expect(menuButtonSlice).toContain(quoted(label));
    }
  });

  test("archive menu-item labels are present", () => {
    for (const label of ["archive", "archiwizuj", "アーカイブ", "アーカイブする"]) {
      expect(archiveItemSlice).toContain(quoted(label));
    }
  });

  test("archive confirmation-button labels are present", () => {
    for (const label of [
      "archive",
      "archiwizuj",
      "アーカイブ",
      "アーカイブする",
      "archive conversation",
    ]) {
      expect(confirmButtonSlice).toContain(quoted(label));
    }
  });

  test("unarchive/restore exclusion labels are present in every matcher that excludes them", () => {
    for (const label of ["unarchive", "restore", "アーカイブを解除"]) {
      expect(archiveItemSlice).toContain(quoted(label));
      expect(confirmButtonSlice).toContain(quoted(label));
      if (label !== "restore") expect(unarchiveMenuSlice).toContain(quoted(label));
      expect(confirmationToastSlice).toContain(quoted(label));
    }
    // Polish restore/unarchive words only appear in the standalone unarchive-detection matcher.
    for (const label of [
      "restore chat",
      "restore conversation",
      "przywróć czat",
      "przywroc czat",
    ]) {
      expect(unarchiveMenuSlice).toContain(quoted(label));
    }
  });

  test("post-archive confirmation toast labels are present", () => {
    for (const label of [
      "archived",
      "conversation archived",
      "chat archived",
      "zarchiwizowano",
      "アーカイブしました",
      "アーカイブされました",
    ]) {
      expect(confirmationToastSlice).toContain(quoted(label));
    }
  });
});
