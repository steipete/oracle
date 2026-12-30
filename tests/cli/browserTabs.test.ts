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

  test("uses the exact tab when the saved URL is home or transient", () => {
    for (const tabUrl of [
      "https://chatgpt.com/",
      "https://chatgpt.com/c/WEB:ec1843c7-f1b2-49eb-bc17-5fc56df65f6f",
    ]) {
      const meta = {
        browser: { runtime: { chromeTargetId: "owned-target", tabUrl } },
      } as SessionMetadata;
      expect(resolveSessionTabRefForTest(meta)).toBe("owned-target");
    }
  });
});
