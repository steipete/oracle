import { createServer } from "node:http";
import { once } from "node:events";
import { createRequire } from "node:module";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { performSessionRun } from "../../src/cli/sessionRunner.js";
import { sessionStore } from "../../src/sessionStore.js";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";
import { ensureModelSelection } from "../../src/browser/pageActions.js";
import { runProviderSubmissionFlow } from "../../src/browser/providerDomFlow.js";

vi.mock("../../src/browser/pageActions.js", async (original) => ({
  ...(await original<typeof import("../../src/browser/pageActions.js")>()),
  navigateToChatGPT: vi.fn(),
  ensureNotBlocked: vi.fn(),
  ensureLoggedIn: vi.fn(),
  ensurePromptReady: vi.fn(),
  ensureChatMode: vi.fn(),
  ensureModelSelection: vi.fn(),
  clearPromptComposer: vi.fn(),
  readAssistantSnapshot: vi.fn(async () => null),
}));
vi.mock("../../src/browser/providerDomFlow.js", async (original) => ({
  ...(await original<typeof import("../../src/browser/providerDomFlow.js")>()),
  runProviderSubmissionFlow: vi.fn(),
}));

const require = createRequire(import.meta.url);
const { Server: WebSocketServer } = createRequire(require.resolve("chrome-remote-interface"))("ws");

afterEach(() => {
  vi.resetAllMocks();
  setOracleHomeDirOverrideForTest(null);
});

async function withChromeStub(
  run: (stub: {
    port: number;
    closed: string[];
    created: string[];
    targets: Set<string>;
  }) => Promise<void>,
  disconnect: boolean,
) {
  const stub = {
    port: 0,
    closed: [] as string[],
    created: [] as string[],
    targets: new Set(["other-run"]),
  };
  const page = (id: string) => ({
    id,
    type: "page",
    title: "ChatGPT",
    url: "https://chatgpt.com/",
    webSocketDebuggerUrl: `ws://127.0.0.1:${stub.port}/devtools/page/${id}`,
  });
  const server = createServer((req, res) => {
    res.setHeader("Content-Type", "application/json");
    if (req.url?.startsWith("/json/new")) {
      stub.targets.add("own-run");
      res.end(JSON.stringify(page("own-run")));
    } else if (req.url?.startsWith("/json/close/")) {
      const id = req.url.slice("/json/close/".length);
      stub.closed.push(id);
      stub.targets.delete(id);
      res.end(JSON.stringify("Target is closing"));
    } else if (req.url === "/json/list") {
      res.end(JSON.stringify([...stub.targets].map(page)));
    } else if (req.url === "/json/version") {
      res.end(JSON.stringify({ Browser: "Chrome/fixture" }));
    } else if (req.url === "/json/protocol") {
      res.end(
        JSON.stringify({
          domains: Object.entries({
            Network: ["enable", "getAllCookies"],
            Page: ["enable", "bringToFront"],
            Runtime: ["enable", "evaluate"],
            Target: ["getTargets", "createTarget"],
          }).map(([domain, commands]) => ({
            domain,
            commands: commands.map((name) => ({ name, parameters: [] })),
          })),
        }),
      );
    } else {
      res.statusCode = 404;
      res.end("{}");
    }
  });
  const sockets = new WebSocketServer({ server });
  sockets.on(
    "connection",
    (socket: {
      on: (event: string, listener: (raw: Buffer) => void) => void;
      send: (data: string) => void;
      close: () => void;
    }) =>
      socket.on("message", (raw: Buffer) => {
        const message = JSON.parse(raw.toString());
        if (disconnect && message.method === "Network.enable") {
          socket.close();
          return;
        }
        let result = {};
        if (message.method === "Runtime.evaluate") {
          const expression = message.params.expression;
          result = {
            result: {
              value:
                expression === "location.href"
                  ? "https://chatgpt.com/"
                  : expression.includes("oracle:target-claim")
                    ? true
                    : [],
            },
          };
        } else if (message.method === "Network.getAllCookies") {
          result = { cookies: [] };
        } else if (message.method === "Target.createTarget") {
          stub.created.push("replacement");
          stub.targets.add("replacement");
          result = { targetId: "replacement" };
        } else if (message.method === "Target.getTargets") {
          result = {
            targetInfos: [...stub.targets].map((targetId) => ({
              ...page(targetId),
              targetId,
            })),
          };
        }
        socket.send(JSON.stringify({ id: message.id, result }));
      }),
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Missing fixture port");
  stub.port = address.port;
  try {
    await run(stub);
  } finally {
    for (const socket of sockets.clients) socket.terminate();
    await new Promise<void>((resolve) => sockets.close(() => resolve()));
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

test.each(
  [
    { submitted: false, borrowed: false, keepBrowser: false, closed: ["own-run"] },
    { submitted: true, borrowed: false, keepBrowser: false, closed: [] },
    { submitted: false, borrowed: true, keepBrowser: false, closed: [] },
    // The send was dispatched, but the run failed before it was confirmed.
    { submitted: false, dispatched: true, borrowed: false, keepBrowser: false, closed: [] },
    { submitted: false, borrowed: false, keepBrowser: true, closed: ["own-run"] },
    // After a dropped connection the tab stays, as the error message says.
    { submitted: false, borrowed: false, keepBrowser: false, closed: [], disconnect: true },
    {
      submitted: false,
      borrowed: false,
      keepBrowser: true,
      closed: [],
      disconnect: true,
      singleTab: true,
    },
    {
      submitted: false,
      borrowed: false,
      keepBrowser: true,
      closed: ["own-run"],
      singleTab: true,
    },
  ].map((entry) => ({ dispatched: false, disconnect: false, singleTab: false, ...entry })),
)(
  "session failure: submitted=$submitted dispatched=$dispatched borrowed=$borrowed keepBrowser=$keepBrowser disconnect=$disconnect singleTab=$singleTab",
  async ({ submitted, dispatched, borrowed, keepBrowser, closed, disconnect, singleTab }) => {
    const root = await mkdtemp(path.join(os.tmpdir(), "oracle-tab-failure-"));
    setOracleHomeDirOverrideForTest(root);
    const sent = submitted || dispatched;
    const failure = sent ? "fixture failure after send" : "Pro is unavailable on this account";
    vi.mocked(ensureModelSelection).mockImplementation(async () => {
      if (!sent) throw new Error(failure);
      return {
        requestedModel: "GPT-5.5 Pro",
        resolvedLabel: "GPT-5.5 Pro",
        verified: true,
        strategy: "select",
        status: "already-selected",
        source: "chatgpt-model-picker",
        capturedAt: new Date().toISOString(),
      };
    });
    vi.mocked(runProviderSubmissionFlow).mockImplementation(async (_adapter, context) => {
      const { onSendDispatch, onPromptSubmitted } = context.state ?? {};
      if (typeof onSendDispatch !== "function" || typeof onPromptSubmitted !== "function")
        throw new Error("Missing submission callback");
      onSendDispatch();
      if (submitted) await onPromptSubmitted();
      throw new Error(failure);
    });
    try {
      await withChromeStub(async (stub) => {
        if (singleTab) stub.targets.clear();
        const runOptions = { prompt: "Fixture consultation", model: "gpt-5.5-pro", file: [] };
        const sessionMeta = await sessionStore.createSession(
          { ...runOptions, mode: "browser" },
          root,
        );
        await expect(
          performSessionRun({
            sessionMeta,
            runOptions: { ...runOptions, sessionId: sessionMeta.id },
            mode: "browser",
            browserConfig: {
              remoteChrome: { host: "127.0.0.1", port: stub.port },
              desiredModel: "GPT-5.5 Pro",
              modelStrategy: "select",
              keepBrowser,
              ...(borrowed ? { browserTabRef: "other-run" } : {}),
            },
            cwd: root,
            log: () => {},
            write: () => true,
            version: "test",
            muteStdout: true,
          }),
        ).rejects.toThrow(disconnect ? /appears still alive/ : failure);
        const metadata = await sessionStore.readSession(sessionMeta.id);
        expect(metadata?.status).toBe("error");
        expect(metadata?.response?.incompleteReason).toBe(
          disconnect ? "chrome-disconnected" : undefined,
        );
        expect(metadata?.browser?.runtime?.promptSubmitted).toBe(submitted);
        expect(stub.closed).toEqual(closed);
        expect(stub.targets.has("other-run")).toBe(!singleTab);
        expect(stub.created).toEqual(singleTab && !disconnect ? ["replacement"] : []);
        expect(stub.targets.size).toBeGreaterThan(0);
        if (!borrowed) expect(stub.targets.has("own-run")).toBe(sent || disconnect);
        expect(runProviderSubmissionFlow).toHaveBeenCalledTimes(sent ? 1 : 0);
      }, disconnect);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
