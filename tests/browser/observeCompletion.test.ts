import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, test, vi } from "vitest";
import {
  DEFAULT_BROWSER_CONFIG,
  normalizeBrowserCompletionMode,
  resolveBrowserConfig,
} from "../../src/browser/config.js";
import type { BrowserCompletionMode } from "../../src/browser/types.js";
import { buildBrowserConfig } from "../../src/cli/browserConfig.js";
import { applyBrowserDefaultsFromConfig } from "../../src/cli/browserDefaults.js";
import { EventEmitter } from "node:events";
import { observeCompletion } from "../../src/browser/actions/observeCompletion.js";
import {
  waitForAssistantResponse,
  buildCompletionVisibilityExpressionForTest,
} from "../../src/browser/actions/assistantResponse.js";

function mockStream() {
  const events = new EventEmitter();
  const listen = (name: string) => (listener: () => void) => {
    events.on(name, listener);
    return () => events.off(name, listener);
  };
  const observer = observeCompletion(
    {
      requestWillBeSent: listen("request"),
      dataReceived: listen("data"),
      loadingFinished: listen("end"),
      loadingFailed: listen("fail"),
    } as never,
    () => {},
  );
  const send = (requestId: string) =>
    events.emit("request", {
      requestId,
      request: { method: "POST", url: "https://chatgpt.com/backend-api/f/conversation" },
    });
  return { events, observer, send };
}

test("requires the pre-Send baseline and keeps stream data scoped to the request and turn", () => {
  const { events, observer, send } = mockStream();
  expect(() => observer.beginTurn(null)).toThrow(/before Send/);
  observer.beginTurn(0);
  send("one");
  send("two");
  events.emit("data", { requestId: "one", dataLength: 42 });
  events.emit("end", { requestId: "two" });
  expect(observer.signal.aborted).toBe(false);
  events.emit("fail", { requestId: "one" });
  expect(observer.signal.aborted).toBe(false);
  send("three");
  events.emit("data", { requestId: "three", dataLength: 42 });
  observer.beginTurn(2);
  events.emit("end", { requestId: "three" });
  expect(observer.signal.aborted).toBe(false);
  observer.dispose();
  expect(events.eventNames()).toEqual([]);
});

test("a mock POST before the wait wakes a sample but cannot finalize a previous answer or quiet preamble", async () => {
  vi.useFakeTimers();
  const { events, observer, send } = mockStream();
  try {
    observer.beginTurn(2);
    send("one");
    events.emit("data", { requestId: "one", dataLength: 42 });
    const old = { messageId: "old", turnIndex: 1, text: "Previous answer" };
    const preamble = { messageId: "new", turnIndex: 3, text: "Synthetic preamble." };
    const final = { ...preamble, text: "Final answer." };
    let snapshot = old;
    let samples = 0;
    const evaluate = async ({
      expression,
      awaitPromise,
    }: {
      expression: string;
      awaitPromise?: boolean;
    }) => {
      if (awaitPromise) return { result: { type: "object", value: preamble } };
      if (expression.includes("extractAssistantTurn")) {
        samples++;
        return { result: { value: snapshot } };
      }
      return {
        result: {
          value:
            snapshot !== preamble &&
            expression === buildCompletionVisibilityExpressionForTest(snapshot, 2),
        },
      };
    };
    const answer = waitForAssistantResponse(
      { evaluate } as never,
      30000,
      () => {},
      2,
      undefined,
      undefined,
      observer.signal,
    );
    await vi.advanceTimersByTimeAsync(100);
    events.emit("end", { requestId: "one" });
    await vi.advanceTimersByTimeAsync(1);
    expect(samples).toBe(2);
    await vi.advanceTimersByTimeAsync(2000);
    snapshot = preamble;
    await vi.advanceTimersByTimeAsync(11000);
    snapshot = final;
    await vi.advanceTimersByTimeAsync(3000);
    await expect(answer).resolves.toMatchObject({ text: final.text, meta: { messageId: "new" } });
  } finally {
    observer.dispose();
    vi.useRealTimers();
  }
});

describe("completion mode: opt-in, poll unchanged by default", () => {
  test("defaults to poll everywhere", async () => {
    expect(DEFAULT_BROWSER_CONFIG.completionMode).toBe("poll");
    expect(resolveBrowserConfig(undefined).completionMode).toBe("poll");
    expect(resolveBrowserConfig({ completionMode: "observe" }).completionMode).toBe("observe");
    expect(resolveBrowserConfig({ completionMode: "nonsense" as never }).completionMode).toBe(
      "poll",
    );
    expect(normalizeBrowserCompletionMode("observe")).toBe("observe");
    expect(normalizeBrowserCompletionMode(undefined)).toBe("poll");
    await expect(buildBrowserConfig({ model: "gpt-6" })).resolves.toMatchObject({
      completionMode: "poll",
    });
    await expect(
      buildBrowserConfig({ model: "gpt-6", completionMode: "observe" }),
    ).resolves.toMatchObject({ completionMode: "observe" });
  });

  test("the config file can opt in; an explicit CLI value wins", () => {
    const fromConfig: { completionMode?: BrowserCompletionMode } = {};
    applyBrowserDefaultsFromConfig(
      fromConfig,
      { browser: { completionMode: "observe" } } as never,
      () => undefined,
    );
    expect(fromConfig.completionMode).toBe("observe");
    const explicit: { completionMode?: BrowserCompletionMode } = {
      completionMode: "poll",
    };
    applyBrowserDefaultsFromConfig(
      explicit,
      { browser: { completionMode: "observe" } } as never,
      (key) => (key === "completionMode" ? "cli" : undefined),
    );
    expect(explicit.completionMode).toBe("poll");
    const unset: { completionMode?: BrowserCompletionMode } = {};
    applyBrowserDefaultsFromConfig(unset, {} as never, () => undefined);
    expect(unset.completionMode).toBeUndefined();
  });
});
describe("completion mode: CLI wiring", () => {
  const OBSERVE_LINE =
    "Browser answer wait: observe (stream progress wakes the standard completion check).";
  const dryRun = async (home: string, extra: string[]): Promise<string> => {
    const execFileAsync = promisify(execFile);
    const { stdout } = await execFileAsync(
      process.execPath,
      [
        "--import",
        "tsx",
        path.join(process.cwd(), "bin", "oracle-cli.ts"),
        "--engine",
        "browser",
        "--model",
        "gpt-6",
        "--dry-run",
        "summary",
        "-p",
        "wiring proof",
        ...extra,
      ],
      {
        env: {
          ...process.env,
          ORACLE_HOME_DIR: home,
          OPENAI_API_KEY: "",
          ORACLE_ENGINE: "",
          ORACLE_NO_DETACH: "1",
        },
        timeout: 60_000,
      },
    );
    return stdout;
  };

  test("--completion-mode observe reaches the resolved browser config; the default stays poll", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-completion-mode-"));
    try {
      const observe = await dryRun(home, ["--completion-mode", "observe"]);
      expect(observe).toContain(OBSERVE_LINE);
      const poll = await dryRun(home, []);
      expect(poll).not.toContain(OBSERVE_LINE);
      // Regression: the flag has no browser- prefix, so its commander key is completionMode.
      await fs.writeFile(
        path.join(home, "config.json"),
        JSON.stringify({ browser: { completionMode: "observe" } }),
      );
      expect(await dryRun(home, [])).toContain(OBSERVE_LINE);
      expect(await dryRun(home, ["--completion-mode", "poll"])).not.toContain(OBSERVE_LINE);
    } finally {
      await fs.rm(home, { recursive: true, force: true });
    }
  }, 120_000);
});
