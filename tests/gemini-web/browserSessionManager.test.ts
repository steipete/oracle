import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { mkdtemp, rm } from "node:fs/promises";

const {
  launchChrome,
  connectWithNewTab,
  connectToRemoteChrome,
  resolveAttachRunningConnection,
  closeTab,
  readDevToolsPort,
  writeDevToolsActivePort,
  writeChromePid,
  cleanupStaleProfileState,
  verifyDevToolsReachable,
} = vi.hoisted(() => ({
  launchChrome: vi.fn(),
  connectWithNewTab: vi.fn(),
  connectToRemoteChrome: vi.fn(),
  resolveAttachRunningConnection: vi.fn(),
  closeTab: vi.fn(async () => undefined),
  readDevToolsPort: vi.fn(async () => null),
  writeDevToolsActivePort: vi.fn(async () => undefined),
  writeChromePid: vi.fn(async () => undefined),
  cleanupStaleProfileState: vi.fn(async () => undefined),
  verifyDevToolsReachable: vi.fn(async () => ({ ok: false, error: "unreachable" })),
}));

vi.mock("../../src/browser/chromeLifecycle.js", () => ({
  launchChrome,
  connectWithNewTab,
  connectToRemoteChrome,
  closeTab,
}));

vi.mock("../../src/browser/attachRunning.js", () => ({ resolveAttachRunningConnection }));

vi.mock("../../src/browser/profileState.js", () => ({
  readDevToolsPort,
  writeDevToolsActivePort,
  writeChromePid,
  cleanupStaleProfileState,
  verifyDevToolsReachable,
}));

describe("openGeminiBrowserSession", () => {
  const originalProfileDir = process.env.ORACLE_BROWSER_PROFILE_DIR;
  let tempRoot: string;

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), "oracle-gemini-profile-"));
    delete process.env.ORACLE_BROWSER_PROFILE_DIR;

    launchChrome.mockReset();
    connectWithNewTab.mockReset();
    connectToRemoteChrome.mockReset();
    resolveAttachRunningConnection.mockReset();
    closeTab.mockClear();
    readDevToolsPort.mockReset();
    writeDevToolsActivePort.mockClear();
    writeChromePid.mockClear();
    cleanupStaleProfileState.mockClear();
    verifyDevToolsReachable.mockReset();

    launchChrome.mockResolvedValue({
      port: 9222,
      pid: 12345,
      kill: vi.fn(),
    });
    connectWithNewTab.mockResolvedValue({
      targetId: "target-1",
      client: {
        close: vi.fn(async () => undefined),
      },
    });
    readDevToolsPort.mockResolvedValue(null);
    verifyDevToolsReachable.mockResolvedValue({ ok: false, error: "unreachable" });
  });

  afterEach(async () => {
    if (originalProfileDir === undefined) {
      delete process.env.ORACLE_BROWSER_PROFILE_DIR;
    } else {
      process.env.ORACLE_BROWSER_PROFILE_DIR = originalProfileDir;
    }
    await rm(tempRoot, { recursive: true, force: true });
  });

  it.each([true, false])(
    "honors host Chrome attachment and closes only its own tab (attachRunning=%s)",
    async (attachRunning) => {
      const endpoint = {
        host: "host.example",
        port: 9333,
        browserWSEndpoint: "ws://host.example:9333/devtools/browser/fixture",
        profileRoot: null,
      };
      resolveAttachRunningConnection.mockResolvedValue(endpoint);
      const close = vi.fn(async () => {});
      const client = { close: vi.fn() };
      connectToRemoteChrome.mockResolvedValue({ client, targetId: "owned-tab", close });
      const { openGeminiBrowserSession } =
        await import("../../src/gemini-web/browserSessionManager.js");
      const browserConfig = {
        attachRunning,
        remoteChrome: { host: endpoint.host, port: endpoint.port },
        approvalWaitMs: 60_000,
      };
      const session = await openGeminiBrowserSession({
        browserConfig,
        keepBrowserDefault: false,
        purpose: "fixture",
      });
      expect(resolveAttachRunningConnection).toHaveBeenCalledWith(
        expect.objectContaining(browserConfig),
        expect.any(Function),
      );
      expect(connectToRemoteChrome).toHaveBeenCalledWith(
        endpoint.host,
        endpoint.port,
        expect.any(Function),
        "about:blank",
        endpoint.browserWSEndpoint,
        { approvalWaitMs: 60_000, fallbackToDefault: false },
      );
      expect(readDevToolsPort).not.toHaveBeenCalled();
      expect(launchChrome).not.toHaveBeenCalled();
      expect(writeDevToolsActivePort).not.toHaveBeenCalled();
      expect(session.client).toBe(client);
      await session.close();
      expect(close).toHaveBeenCalledWith({ preserveTarget: false });
    },
  );

  it.each([{}, { noFocus: true }])(
    "keeps the startup window on a cold Gemini launch (%j)",
    async (browserConfig) => {
      // Gemini still opens its tab through /json/new, and a failed open falls back to the
      // startup page, so its launch must not go windowless under the no-focus default.
      const { openGeminiBrowserSession } =
        await import("../../src/gemini-web/browserSessionManager.js");
      const session = await openGeminiBrowserSession({
        browserConfig: { ...browserConfig, manualLoginProfileDir: tempRoot },
        keepBrowserDefault: true,
        purpose: "fixture",
      });
      expect(launchChrome).toHaveBeenCalledOnce();
      expect(launchChrome.mock.calls[0]?.[0]).toMatchObject({ noFocus: false });
      expect(connectWithNewTab).toHaveBeenCalledWith(9222, expect.any(Function), undefined);
      await session.close();
    },
  );

  it("prefers an explicit manual-login profile dir over the environment", async () => {
    const explicitDir = path.join(tempRoot, "explicit-profile");
    process.env.ORACLE_BROWSER_PROFILE_DIR = path.join(tempRoot, "env-profile");

    const { openGeminiBrowserSession } =
      await import("../../src/gemini-web/browserSessionManager.js");
    const session = await openGeminiBrowserSession({
      browserConfig: { manualLoginProfileDir: explicitDir },
      keepBrowserDefault: false,
      purpose: "test",
    });

    expect(session.profileDir).toBe(explicitDir);
    expect(launchChrome).toHaveBeenCalledWith(
      expect.objectContaining({
        manualLogin: true,
        manualLoginProfileDir: explicitDir,
      }),
      explicitDir,
      expect.any(Function),
    );
  });

  it("uses ORACLE_BROWSER_PROFILE_DIR when no explicit profile dir is set", async () => {
    const envDir = path.join(tempRoot, "env-profile");
    process.env.ORACLE_BROWSER_PROFILE_DIR = envDir;

    const { openGeminiBrowserSession } =
      await import("../../src/gemini-web/browserSessionManager.js");
    const session = await openGeminiBrowserSession({
      browserConfig: {},
      keepBrowserDefault: true,
      purpose: "test",
    });

    expect(session.profileDir).toBe(envDir);
    expect(launchChrome).toHaveBeenCalledWith(
      expect.objectContaining({
        keepBrowser: true,
        manualLogin: true,
        manualLoginProfileDir: envDir,
      }),
      envDir,
      expect.any(Function),
    );
  });

  it("ignores blank environment profile dirs and falls back to the default", async () => {
    process.env.ORACLE_BROWSER_PROFILE_DIR = "   ";
    const homedir = path.join(tempRoot, "home");
    const homedirSpy = vi.spyOn(os, "homedir").mockReturnValue(homedir);
    const defaultDir = path.join(homedir, ".oracle", "browser-profile");

    const { openGeminiBrowserSession } =
      await import("../../src/gemini-web/browserSessionManager.js");
    const session = await openGeminiBrowserSession({
      browserConfig: {},
      keepBrowserDefault: false,
      purpose: "test",
    });

    expect(session.profileDir).toBe(defaultDir);
    expect(launchChrome).toHaveBeenCalledWith(
      expect.objectContaining({
        manualLogin: true,
        manualLoginProfileDir: defaultDir,
      }),
      defaultDir,
      expect.any(Function),
    );
    homedirSpy.mockRestore();
  });

  it("retains the local browser window when close requests preserveBrowser, while keeping normal close unchanged", async () => {
    const kill = vi.fn();
    const clientClose = vi.fn(async () => undefined);
    launchChrome.mockResolvedValue({ port: 9222, pid: 12345, kill });
    connectWithNewTab.mockResolvedValue({
      targetId: "target-1",
      client: { close: clientClose },
    });

    const { openGeminiBrowserSession } =
      await import("../../src/gemini-web/browserSessionManager.js");

    const preserved = await openGeminiBrowserSession({
      browserConfig: { manualLoginProfileDir: tempRoot },
      keepBrowserDefault: false,
      purpose: "preserve-test",
    });
    await preserved.close({ preserveBrowser: true });
    expect(clientClose).toHaveBeenCalledTimes(1);
    expect(closeTab).not.toHaveBeenCalled();
    expect(kill).not.toHaveBeenCalled();
    expect(cleanupStaleProfileState).not.toHaveBeenCalled();

    const normal = await openGeminiBrowserSession({
      browserConfig: { manualLoginProfileDir: tempRoot },
      keepBrowserDefault: false,
      purpose: "normal-close-test",
    });
    await normal.close();
    expect(closeTab).toHaveBeenCalledWith(9222, "target-1", expect.any(Function));
    expect(clientClose).toHaveBeenCalledTimes(2);
    expect(kill).toHaveBeenCalledTimes(1);
    expect(cleanupStaleProfileState).toHaveBeenCalledTimes(1);
  });

  it("preserves the remote target when close requests preserveBrowser", async () => {
    const endpoint = {
      host: "host.example",
      port: 9333,
      browserWSEndpoint: "ws://host.example:9333/devtools/browser/fixture",
      profileRoot: null,
    };
    resolveAttachRunningConnection.mockResolvedValue(endpoint);
    const close = vi.fn(async () => undefined);
    connectToRemoteChrome.mockResolvedValue({
      client: { close: vi.fn() },
      targetId: "owned-tab",
      close,
    });

    const { openGeminiBrowserSession } =
      await import("../../src/gemini-web/browserSessionManager.js");
    const session = await openGeminiBrowserSession({
      browserConfig: {
        attachRunning: true,
        remoteChrome: { host: endpoint.host, port: endpoint.port },
      },
      keepBrowserDefault: false,
      purpose: "remote-preserve-test",
    });

    await session.close({ preserveBrowser: true });
    expect(close).toHaveBeenCalledWith({ preserveTarget: true });
  });
});
