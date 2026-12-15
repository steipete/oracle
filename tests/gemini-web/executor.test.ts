import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";

let testOracleHome: string | null = null;

async function setGeminiAuthuserConfig(authuser: string | number): Promise<void> {
  if (!testOracleHome) throw new Error("Test Oracle home was not initialized.");
  await writeFile(
    path.join(testOracleHome, "config.json"),
    JSON.stringify({ browser: { geminiAuthuser: authuser } }),
    "utf8",
  );
}

const {
  launchChrome,
  connectWithNewTab,
  closeTab,
  killChrome,
  resolveBrowserConfig,
  readDevToolsPort,
  writeDevToolsActivePort,
  writeChromePid,
  cleanupStaleProfileState,
  verifyDevToolsReachable,
  delay,
} = vi.hoisted(() => ({
  launchChrome: vi.fn(),
  connectWithNewTab: vi.fn(),
  closeTab: vi.fn(async () => undefined),
  killChrome: vi.fn(async () => undefined),
  resolveBrowserConfig: vi.fn((input: unknown) => input),
  readDevToolsPort: vi.fn(async () => null),
  writeDevToolsActivePort: vi.fn(async () => undefined),
  writeChromePid: vi.fn(async () => undefined),
  cleanupStaleProfileState: vi.fn(async () => undefined),
  verifyDevToolsReachable: vi.fn(async () => ({ ok: false, error: "unreachable" })),
  delay: vi.fn(async (_ms?: number) => undefined),
}));

const runGeminiWebWithFallback = vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => ({
  rawResponseText: "",
  text: "ok",
  thoughts: "thinking",
  metadata: { cid: "1" },
  images: [],
  effectiveModel: "gemini-3.1-pro",
}));

const saveFirstGeminiImageFromOutput = vi.fn<(...args: unknown[]) => Promise<unknown>>(
  async () => ({
    saved: true,
    imageCount: 1,
  }),
);

vi.mock("../../src/gemini-web/client.js", () => ({
  runGeminiWebWithFallback,
  buildGeminiAppUrl: (authuser?: string | null) =>
    authuser
      ? `https://gemini.google.com/app?authuser=${encodeURIComponent(authuser)}`
      : "https://gemini.google.com/app",
  resolveGeminiAccountPathPrefix: (url: string, authuser?: string | null) => {
    const match = new URL(url).pathname.match(/^\/u\/(\d+)(?:\/|$)/);
    const prefix = match ? `/u/${match[1]}` : "";
    if (authuser && !prefix) {
      throw new Error("Gemini did not resolve the configured account selector.");
    }
    if (authuser && /^\d+$/.test(authuser) && prefix !== `/u/${authuser}`) {
      throw new Error("Gemini resolved a different account than the configured authuser selector.");
    }
    return prefix;
  },
  saveFirstGeminiImageFromOutput,
}));

const getCookies = vi.fn(async () => ({
  cookies: [
    {
      name: "__Secure-1PSID",
      value: "psid",
      domain: "google.com",
      path: "/",
      secure: true,
      httpOnly: true,
    },
    {
      name: "__Secure-1PSIDTS",
      value: "psidts",
      domain: "google.com",
      path: "/",
      secure: true,
      httpOnly: true,
    },
  ],
  warnings: [] as string[],
}));
vi.mock("@steipete/sweet-cookie", () => ({ getCookies }));
vi.mock("../../src/browser/chromeLifecycle.js", () => ({
  launchChrome,
  connectWithNewTab,
  closeTab,
}));
vi.mock("../../src/browser/config.js", () => ({
  resolveBrowserConfig,
}));
vi.mock("../../src/browser/profileState.js", () => ({
  readDevToolsPort,
  writeDevToolsActivePort,
  writeChromePid,
  cleanupStaleProfileState,
  verifyDevToolsReachable,
}));
vi.mock("../../src/browser/utils.js", () => ({
  delay,
}));

function requiredGeminiCookies() {
  return [
    {
      name: "__Secure-1PSID",
      value: "psid",
      domain: "google.com",
      path: "/",
      secure: true,
      httpOnly: true,
    },
    {
      name: "__Secure-1PSIDTS",
      value: "psidts",
      domain: "google.com",
      path: "/",
      secure: true,
      httpOnly: true,
    },
  ];
}

describe("gemini-web executor", () => {
  beforeEach(async () => {
    testOracleHome = await mkdtemp(path.join(os.tmpdir(), "oracle-gemini-config-"));
    setOracleHomeDirOverrideForTest(testOracleHome);
    runGeminiWebWithFallback.mockClear();
    saveFirstGeminiImageFromOutput.mockClear();
    getCookies.mockClear();
    launchChrome.mockReset();
    connectWithNewTab.mockReset();
    closeTab.mockClear();
    resolveBrowserConfig.mockClear();
    readDevToolsPort.mockReset();
    writeDevToolsActivePort.mockClear();
    writeChromePid.mockClear();
    cleanupStaleProfileState.mockClear();
    verifyDevToolsReachable.mockReset();
    delay.mockClear();
    killChrome.mockClear();

    launchChrome.mockResolvedValue({
      port: 9222,
      pid: 12345,
      kill: killChrome,
    });
    const runtimeEvaluate = vi.fn(async ({ expression }: { expression?: string }) => {
      const source = String(expression ?? "");
      if (source === "location.href") {
        return { result: { value: "https://gemini.google.com/u/1/app" } };
      }
      if (source.includes("requiresLogin")) {
        return {
          result: {
            value: {
              ready: true,
              requiresLogin: false,
              href: "https://gemini.google.com/app",
            },
          },
        };
      }
      if (source.includes("toolbox-drawer-button")) {
        return { result: { value: "clicked" } };
      }
      if (source.includes("not-found-or-ambiguous")) {
        return { result: { value: "clicked" } };
      }
      if (source.includes("Deselect")) {
        return { result: { value: true } };
      }
      if (source.includes("document.execCommand")) {
        return { result: { value: "typed" } };
      }
      if (source.includes("button.send-button")) {
        return { result: { value: "clicked" } };
      }
      if (source.includes("response-footer") && source.includes("status: 'done'")) {
        return {
          result: {
            value: JSON.stringify({ status: "done", text: "deep-think answer" }),
          },
        };
      }
      if (source.includes("thoughts-header-button") && source.includes("click")) {
        return { result: { value: "no-toggle" } };
      }
      if (source.includes("model-thoughts") && source.includes("textContent")) {
        return { result: { value: "" } };
      }
      return { result: { value: null } };
    });
    connectWithNewTab.mockResolvedValue({
      targetId: "target-1",
      client: {
        Runtime: {
          enable: vi.fn(async () => undefined),
          evaluate: runtimeEvaluate,
        },
        Network: {
          enable: vi.fn(async () => undefined),
          getCookies: vi.fn(async () => ({ cookies: requiredGeminiCookies() })),
        },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: vi.fn(async () => undefined),
      },
    });
    readDevToolsPort.mockResolvedValue(null);
    verifyDevToolsReachable.mockResolvedValue({ ok: false, error: "unreachable" });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    setOracleHomeDirOverrideForTest(null);
    if (testOracleHome) await rm(testOracleHome, { recursive: true, force: true });
    testOracleHome = null;
  });

  it("uses the canonical model instead of a conflicting picker label", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await createGeminiWebExecutor({})({
      prompt: "fixture",
      model: "gemini-3.5-flash",
      config: { desiredModel: "Gemini 3 Pro" },
      log: () => {},
    });
    expect(runGeminiWebWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ model: "gemini-3.5-flash" }),
    );
  });

  it("propagates caller cancellation to the HTTP transport", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const cancellation = new AbortController();
    let transportSignal: AbortSignal | undefined;
    runGeminiWebWithFallback.mockImplementationOnce(async (request) => {
      transportSignal = (request as { signal: AbortSignal }).signal;
      cancellation.abort();
      throw new Error("fixture-stop");
    });
    await expect(
      createGeminiWebExecutor({})({
        prompt: "fixture",
        model: "gemini-3.5-flash",
        signal: cancellation.signal,
        log: () => {},
      }),
    ).rejects.toThrow("fixture-stop");
    expect(transportSignal?.aborted).toBe(true);
  });

  it("builds a generate-image prompt with aspect ratio and passes attachments", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "oracle-gemini-exec-"));
    const outPath = path.join(tempDir, "gen.jpg");

    const exec = createGeminiWebExecutor({
      generateImage: outPath,
      aspectRatio: "1:1",
      showThoughts: true,
    });
    const result = await exec({
      prompt: "a cute robot holding a banana",
      attachments: [{ path: "/tmp/attach.txt", displayPath: "attach.txt" }],
      config: { desiredModel: "Gemini 3 Pro", chromeProfile: "Default" },
      log: () => {},
    });

    expect(runGeminiWebWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-3.1-pro",
        prompt: "Generate an image: a cute robot holding a banana (aspect ratio: 1:1)",
        files: ["/tmp/attach.txt"],
      }),
    );
    expect(saveFirstGeminiImageFromOutput).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      outPath,
      expect.any(AbortSignal),
    );
    expect(result.answerMarkdown).toContain("## Thinking");
    expect(result.answerMarkdown).toContain("Generated 1 image(s).");
  });

  it("runs the edit flow as two calls and uses intro metadata", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const tempDir = await mkdtemp(path.join(os.tmpdir(), "oracle-gemini-exec-"));
    const inPath = path.join(tempDir, "in.png");
    const outPath = path.join(tempDir, "out.jpg");

    runGeminiWebWithFallback
      .mockResolvedValueOnce({
        rawResponseText: "",
        text: "intro",
        thoughts: null,
        metadata: { chat: "meta" },
        images: [],
        effectiveModel: "gemini-3.1-pro",
      })
      .mockResolvedValueOnce({
        rawResponseText: "",
        text: "edited",
        thoughts: null,
        metadata: null,
        images: [],
        effectiveModel: "gemini-3.1-pro",
      });

    const exec = createGeminiWebExecutor({ editImage: inPath, outputPath: outPath });
    await exec({
      prompt: "add sunglasses",
      attachments: [],
      config: { desiredModel: "Gemini 3 Pro", chromeProfile: "Default" },
      log: () => {},
    });

    expect(runGeminiWebWithFallback).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({
        prompt: "Here is an image to edit",
        files: [inPath],
        chatMetadata: null,
      }),
    );
    expect(runGeminiWebWithFallback).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ chatMetadata: { chat: "meta" } }),
    );
    expect(saveFirstGeminiImageFromOutput).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      outPath,
      expect.any(AbortSignal),
    );
  });

  it("uses chromeCookiePath when provided", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const exec = createGeminiWebExecutor({});
    await exec({
      prompt: "hello",
      attachments: [],
      config: { desiredModel: "Gemini 3 Pro", chromeCookiePath: "/tmp/Cookies" },
      log: () => {},
    });
    expect(getCookies).toHaveBeenCalledWith(
      expect.objectContaining({ chromeProfile: "/tmp/Cookies" }),
    );
  });

  it("uses inline cookies when cookie sync is disabled", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const exec = createGeminiWebExecutor({});
    await exec({
      prompt: "hello",
      attachments: [],
      config: {
        desiredModel: "Gemini 3 Pro",
        cookieSync: false,
        inlineCookies: [
          { name: "__Secure-1PSID", value: "psid", domain: "google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: "psidts", domain: "google.com", path: "/" },
        ],
        inlineCookiesSource: "test",
      },
      log: () => {},
    });
    expect(getCookies).not.toHaveBeenCalled();
  });

  it("passes the configured Gemini account selector to the HTTP client", async () => {
    await setGeminiAuthuserConfig("work@example.com");
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await createGeminiWebExecutor({})({
      prompt: "hello",
      model: "gemini-3.1-pro",
      attachments: [],
      config: {
        cookieSync: false,
        inlineCookies: [
          { name: "__Secure-1PSID", value: "psid", domain: "google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: "psidts", domain: "google.com", path: "/" },
        ],
      },
      log: () => {},
    });
    expect(runGeminiWebWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ authuser: "work@example.com" }),
    );
  });

  it("normalizes a numeric Google account slot before passing it to the HTTP client", async () => {
    await setGeminiAuthuserConfig(1);
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await createGeminiWebExecutor({})({
      prompt: "hello",
      model: "gemini-3.1-pro",
      attachments: [],
      config: {
        cookieSync: false,
        inlineCookies: [
          { name: "__Secure-1PSID", value: "psid", domain: "google.com", path: "/" },
          { name: "__Secure-1PSIDTS", value: "psidts", domain: "google.com", path: "/" },
        ],
      },
      log: () => {},
    });
    expect(runGeminiWebWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ authuser: "1" }),
    );
  });

  it("includes cookie read warnings in the missing-cookie error", async () => {
    getCookies.mockImplementationOnce(async () => ({
      cookies: [],
      warnings: [
        "node:sqlite failed reading Chrome cookies (requires modern Chromium, e.g. Chrome >= 100): Value is too large to be represented as a JavaScript number: 13449189465095212",
      ],
    }));

    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const exec = createGeminiWebExecutor({});

    await expect(
      exec({
        prompt: "hello",
        attachments: [],
        config: { desiredModel: "Gemini 3 Pro", chromeProfile: "Default" },
        log: () => {},
      }),
    ).rejects.toThrow(
      /Cookie read warnings:.*Value is too large to be represented as a JavaScript number[\s\S]*--browser-manual-login[\s\S]*--browser-inline-cookies-file/s,
    );
  });

  it("uses DOM automation for gemini deep-think without keychain cookie reads", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const exec = createGeminiWebExecutor({});
    const result = await exec({
      prompt: "hello",
      attachments: [],
      config: { desiredModel: "gemini-3-deep-think", keepBrowser: false },
      log: () => {},
    });

    expect(result.answerText).toBe("deep-think answer");
    expect(getCookies).not.toHaveBeenCalled();
    expect(launchChrome).toHaveBeenCalled();
    expect(connectWithNewTab).toHaveBeenCalled();
    expect(closeTab).toHaveBeenCalled();
    expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
  });

  it("rejects unknown explicit DOM models before browser or HTTP activity", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await expect(
      createGeminiWebExecutor({ browserMode: "dom" })({ prompt: "hello", model: "gemini-unknown" }),
    ).rejects.toThrow("Unsupported Gemini model for explicit DOM");
    expect(launchChrome).not.toHaveBeenCalled();
    expect(getCookies).not.toHaveBeenCalled();
    expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
  });

  it("opts into Extended Thinking without cookies or HTTP", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const result = await createGeminiWebExecutor({ browserMode: "dom" })({
      prompt: "hello",
      model: "gemini-3.1-pro",
      attachments: [],
      config: { keepBrowser: false },
    });
    expect(result.answerText).toBe("deep-think answer");
    expect(getCookies).not.toHaveBeenCalled();
    expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
    const expressions = connectWithNewTab.mock.results[0].value;
    const { client } = await expressions;
    expect(
      client.Runtime.evaluate.mock.calls.some(([arg]: [{ expression: string }]) =>
        arg.expression.includes("complex problem solving"),
      ),
    ).toBe(true);
  });

  it("opens the configured Google account in Gemini DOM mode", async () => {
    await setGeminiAuthuserConfig("work@example.com");
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await createGeminiWebExecutor({ browserMode: "dom" })({
      prompt: "hello",
      model: "gemini-3.1-pro",
      attachments: [],
      config: { keepBrowser: false },
    });
    const { client } = await connectWithNewTab.mock.results[0].value;
    expect(client.Page.navigate).toHaveBeenCalledWith({
      url: "https://gemini.google.com/app?authuser=work%40example.com",
    });
  });

  it("fails closed in Gemini DOM mode when the configured account selector is unresolved", async () => {
    await setGeminiAuthuserConfig("work@example.com");
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "unresolved",
      client: {
        Runtime: {
          enable: vi.fn(async () => undefined),
          evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
            result: {
              value:
                expression === "location.href"
                  ? "https://gemini.google.com/app"
                  : { ready: true, requiresLogin: false },
            },
          })),
        },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: vi.fn(async () => undefined),
      },
    });
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await expect(
      createGeminiWebExecutor({ browserMode: "dom" })({
        prompt: "hello",
        model: "gemini-3.1-pro",
        attachments: [],
        config: { keepBrowser: false },
      }),
    ).rejects.toThrow("Gemini did not resolve the configured account selector.");
    expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();
    expect(killChrome).not.toHaveBeenCalled();
  });

  it("does not retry failed DOM selection over HTTP", async () => {
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "failure",
      client: {
        Runtime: {
          enable: vi.fn(),
          evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
            result: { value: expression.includes("requiresLogin") ? { ready: true } : "not-found" },
          })),
        },
        Page: { enable: vi.fn(), navigate: vi.fn() },
        close: vi.fn(),
      },
    });
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await expect(
      createGeminiWebExecutor({ browserMode: "dom" })({
        prompt: "hello",
        model: "gemini-3.1-pro",
        attachments: [],
        config: { keepBrowser: false },
      }),
    ).rejects.toThrow("Extended Thinking toggle is not accessible");
    expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
    expect(getCookies).not.toHaveBeenCalled();
    expect(closeTab).toHaveBeenCalled();
  });

  it("falls back to HTTP/header path for gemini deep-think when attachments are present", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const exec = createGeminiWebExecutor({});
    await exec({
      prompt: "summarize this file",
      attachments: [{ path: "/tmp/attach.txt", displayPath: "attach.txt" }],
      config: { desiredModel: "gemini-3-deep-think", chromeProfile: "Default" },
      log: () => {},
    });

    expect(getCookies).toHaveBeenCalled();
    expect(runGeminiWebWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({
        model: "gemini-3-pro-deep-think",
        files: ["/tmp/attach.txt"],
      }),
    );
  });

  it("keeps the launched browser alive when Deep Think uses the keep-browser default", async () => {
    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const exec = createGeminiWebExecutor({});
    await exec({
      prompt: "hello",
      attachments: [],
      config: { desiredModel: "gemini-3-deep-think" },
      log: () => {},
    });

    expect(closeTab).not.toHaveBeenCalled();
    expect(killChrome).not.toHaveBeenCalled();
  });

  it("waits for manual login on accounts.google.com before validating the resolved account URL", async () => {
    await setGeminiAuthuserConfig(1);
    const getCdpCookies = vi
      .fn()
      .mockResolvedValueOnce({ cookies: [] })
      .mockResolvedValueOnce({ cookies: requiredGeminiCookies() })
      .mockResolvedValueOnce({ cookies: requiredGeminiCookies() });
    const evaluate = vi
      .fn()
      .mockResolvedValueOnce({
        result: { value: "https://accounts.google.com/v3/signin/identifier" },
      })
      .mockResolvedValueOnce({ result: { value: "https://gemini.google.com/u/1/app" } });
    const clientClose = vi.fn(async () => undefined);
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "manual-login-ok",
      client: {
        Runtime: { enable: vi.fn(async () => undefined), evaluate },
        Network: { enable: vi.fn(async () => undefined), getCookies: getCdpCookies },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: clientClose,
      },
    });

    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await createGeminiWebExecutor({})({
      prompt: "hello",
      model: "gemini-3.1-pro",
      attachments: [],
      config: { manualLogin: true, keepBrowser: false },
      log: () => {},
    });

    expect(getCdpCookies).toHaveBeenCalledTimes(3);
    expect(evaluate).toHaveBeenCalledTimes(2);
    expect(runGeminiWebWithFallback).toHaveBeenCalledWith(
      expect.objectContaining({ authuser: "1" }),
    );
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(killChrome).toHaveBeenCalledTimes(1);
    expect(clientClose).toHaveBeenCalledTimes(1);
  });

  it("fails closed on wrong numeric slot after manual login and retains the browser window", async () => {
    await setGeminiAuthuserConfig(1);
    const getCdpCookies = vi
      .fn()
      .mockResolvedValueOnce({ cookies: [] })
      .mockResolvedValueOnce({ cookies: requiredGeminiCookies() });
    const evaluate = vi.fn(async () => ({
      result: { value: "https://gemini.google.com/u/0/app" },
    }));
    const clientClose = vi.fn(async () => undefined);
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "manual-login-wrong-slot",
      client: {
        Runtime: { enable: vi.fn(async () => undefined), evaluate },
        Network: { enable: vi.fn(async () => undefined), getCookies: getCdpCookies },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: clientClose,
      },
    });

    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await expect(
      createGeminiWebExecutor({})({
        prompt: "hello",
        model: "gemini-3.1-pro",
        attachments: [],
        config: { manualLogin: true, keepBrowser: false },
        log: () => {},
      }),
    ).rejects.toThrow("Gemini resolved a different account than the configured authuser selector.");

    expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
    expect(closeTab).not.toHaveBeenCalled();
    expect(killChrome).not.toHaveBeenCalled();
    expect(clientClose).toHaveBeenCalledTimes(1);
  });

  it("retains the browser window when manual login times out", async () => {
    await setGeminiAuthuserConfig(1);
    let now = 1_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    delay.mockImplementation(async (ms = 0) => {
      now += ms;
      return undefined;
    });
    const clientClose = vi.fn(async () => undefined);
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "manual-login-timeout",
      client: {
        Runtime: {
          enable: vi.fn(async () => undefined),
          evaluate: vi.fn(async () => ({
            result: { value: "https://accounts.google.com/v3/signin/identifier" },
          })),
        },
        Network: {
          enable: vi.fn(async () => undefined),
          getCookies: vi.fn(async () => ({ cookies: [] })),
        },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: clientClose,
      },
    });

    try {
      const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
      await expect(
        createGeminiWebExecutor({})({
          prompt: "hello",
          model: "gemini-3.1-pro",
          attachments: [],
          config: { manualLogin: true, keepBrowser: false },
          log: () => {},
        }),
      ).rejects.toThrow("Timed out waiting for Google sign-in (5 minutes).");

      expect(runGeminiWebWithFallback).not.toHaveBeenCalled();
      expect(closeTab).not.toHaveBeenCalled();
      expect(killChrome).not.toHaveBeenCalled();
      expect(clientClose).toHaveBeenCalledTimes(1);
    } finally {
      nowSpy.mockRestore();
      delay.mockImplementation(async () => undefined);
    }
  });

  it("waits for sign-in in Gemini DOM mode before validating the resolved account slot", async () => {
    await setGeminiAuthuserConfig(1);
    let uiChecks = 0;
    const evaluate = vi.fn(async ({ expression }: { expression?: string }) => {
      const source = String(expression ?? "");
      if (source.includes("requiresLogin")) {
        uiChecks += 1;
        if (uiChecks === 1) {
          return {
            result: {
              value: {
                ready: false,
                requiresLogin: true,
                href: "https://accounts.google.com/v3/signin/identifier",
              },
            },
          };
        }
        return {
          result: {
            value: {
              ready: true,
              requiresLogin: false,
              href: "https://gemini.google.com/u/1/app",
            },
          },
        };
      }
      if (source === "location.href") {
        return {
          result: {
            value:
              uiChecks < 2
                ? "https://accounts.google.com/v3/signin/identifier"
                : "https://gemini.google.com/u/1/app",
          },
        };
      }
      if (source.includes("toolbox-drawer-button")) return { result: { value: "clicked" } };
      if (source.includes("not-found-or-ambiguous")) return { result: { value: "clicked" } };
      if (source.includes("Deselect")) return { result: { value: true } };
      if (source.includes("document.execCommand")) return { result: { value: "typed" } };
      if (source.includes("button.send-button")) return { result: { value: "clicked" } };
      if (source.includes("response-footer") && source.includes("status: 'done'")) {
        return { result: { value: JSON.stringify({ status: "done", text: "post-login answer" }) } };
      }
      if (source.includes("thoughts-header-button") && source.includes("click")) {
        return { result: { value: "no-toggle" } };
      }
      return { result: { value: null } };
    });
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "dom-login-ok",
      client: {
        Runtime: { enable: vi.fn(async () => undefined), evaluate },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: vi.fn(async () => undefined),
      },
    });

    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    const result = await createGeminiWebExecutor({ browserMode: "dom" })({
      prompt: "hello",
      model: "gemini-3.1-pro",
      attachments: [],
      config: { keepBrowser: false },
    });

    expect(result.answerText).toBe("post-login answer");
    expect(uiChecks).toBe(2);
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(killChrome).toHaveBeenCalledTimes(1);
  });

  it("fails closed on wrong numeric slot in DOM mode before mode selection or prompt submission and retains the window", async () => {
    await setGeminiAuthuserConfig(1);
    const evaluate = vi.fn(async ({ expression }: { expression?: string }) => {
      const source = String(expression ?? "");
      if (source.includes("requiresLogin")) {
        return { result: { value: { ready: true, requiresLogin: false } } };
      }
      if (source === "location.href") {
        return { result: { value: "https://gemini.google.com/u/0/app" } };
      }
      return { result: { value: "unexpected" } };
    });
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "dom-wrong-slot",
      client: {
        Runtime: { enable: vi.fn(async () => undefined), evaluate },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: vi.fn(async () => undefined),
      },
    });

    const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
    await expect(
      createGeminiWebExecutor({ browserMode: "dom" })({
        prompt: "hello",
        model: "gemini-3.1-pro",
        attachments: [],
        config: { keepBrowser: false },
      }),
    ).rejects.toThrow("Gemini resolved a different account than the configured authuser selector.");

    const expressions = evaluate.mock.calls.map(([arg]: [{ expression?: string }]) =>
      String(arg?.expression ?? ""),
    );
    expect(expressions.some((expr) => expr.includes("toolbox-drawer-button"))).toBe(false);
    expect(expressions.some((expr) => expr.includes("document.execCommand"))).toBe(false);
    expect(expressions.some((expr) => expr.includes("button.send-button"))).toBe(false);
    expect(closeTab).not.toHaveBeenCalled();
    expect(killChrome).not.toHaveBeenCalled();
  });

  it("retains the browser window when Gemini DOM mode times out on the sign-in flow", async () => {
    await setGeminiAuthuserConfig(1);
    let now = 2_000_000;
    const nowSpy = vi.spyOn(Date, "now").mockImplementation(() => now);
    delay.mockImplementation(async (ms = 0) => {
      now += ms;
      return undefined;
    });
    const evaluate = vi.fn(async ({ expression }: { expression?: string }) => {
      const source = String(expression ?? "");
      if (source.includes("requiresLogin")) {
        return { result: { value: { ready: false, requiresLogin: true } } };
      }
      return { result: { value: "https://accounts.google.com/v3/signin/identifier" } };
    });
    connectWithNewTab.mockResolvedValueOnce({
      targetId: "dom-login-timeout",
      client: {
        Runtime: { enable: vi.fn(async () => undefined), evaluate },
        Page: {
          enable: vi.fn(async () => undefined),
          navigate: vi.fn(async () => ({ frameId: "f-1" })),
        },
        close: vi.fn(async () => undefined),
      },
    });

    try {
      const { createGeminiWebExecutor } = await import("../../src/gemini-web/executor.js");
      await expect(
        createGeminiWebExecutor({ browserMode: "dom" })({
          prompt: "hello",
          model: "gemini-3.1-pro",
          attachments: [],
          config: { keepBrowser: false, inputTimeoutMs: 2_000 },
        }),
      ).rejects.toThrow("Gemini is showing a sign-in flow. Please sign in in Chrome and retry.");

      expect(closeTab).not.toHaveBeenCalled();
      expect(killChrome).not.toHaveBeenCalled();
    } finally {
      nowSpy.mockRestore();
      delay.mockImplementation(async () => undefined);
    }
  });
});
