import { describe, expect, test } from "vitest";
import { resolveSessionTabRefForTest } from "../../src/cli/browserTabs.js";
import type { SessionMetadata } from "../../src/sessionStore.js";

describe("browser tab CLI helpers", () => {
  test("prefers stable conversation URLs over stale Chrome target ids", () => {
    const meta = {
      id: "session-1",
      createdAt: "2026-05-05T00:00:00.000Z",
      status: "completed",
      options: {},
      mode: "browser",
      browser: {
        runtime: {
          chromeTargetId: "stale-target",
          tabUrl: "https://chatgpt.com/c/runtime-conversation",
          conversationId: "runtime-conversation",
        },
      },
    } as SessionMetadata;

    expect(resolveSessionTabRefForTest(meta)).toBe("https://chatgpt.com/c/runtime-conversation");
  });

  test("prefers a saved conversation ID to a home or transient URL", () => {
    const meta = {
      browser: { runtime: { conversationId: "saved-id", tabUrl: "https://chatgpt.com/" } },
    } as SessionMetadata;

    expect(resolveSessionTabRefForTest(meta)).toBe("saved-id");
  });
});
