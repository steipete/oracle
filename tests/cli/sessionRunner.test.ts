import { createHash } from "node:crypto";
import fs from "node:fs";
import fsPromises from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

vi.mock("../../src/oracle.ts", async () => {
  const actual = await vi.importActual<typeof import("../../src/oracle.ts")>("../../src/oracle.ts");
  return {
    ...actual,
    runOracle: vi.fn(),
  };
});

vi.mock("../../src/oracle/multiModelRunner.ts", () => ({
  runMultiModelApiSession: vi.fn(),
}));

vi.mock("../../src/browser/sessionRunner.ts", () => ({
  runBrowserSessionExecution: vi.fn(),
  ensureSessionArtifacts: vi.fn(async ({ existingArtifacts }) => existingArtifacts),
}));

vi.mock("../../src/browser/reattach.ts", () => ({
  resumeBrowserSession: vi.fn(),
}));

vi.mock("../../src/cli/notifier.ts", () => ({
  sendSessionNotification: vi.fn(),
  deriveNotificationSettingsFromMetadata: vi.fn(() => ({ enabled: true, sound: false })),
}));

const sessionStoreMock = vi.hoisted(() => ({
  updateSession: vi.fn(),
  createLogWriter: vi.fn(),
  updateModelRun: vi.fn(),
  readLog: vi.fn(),
  readSession: vi.fn(),
  readRequest: vi.fn(),
  ensureStorage: vi.fn(),
  listSessions: vi.fn(),
  filterSessions: vi.fn(),
  getPaths: vi.fn(),
  readModelLog: vi.fn(),
  sessionsDir: vi.fn().mockReturnValue("/tmp/.oracle/sessions"),
}));

vi.mock("../../src/sessionStore.ts", () => ({
  sessionStore: sessionStoreMock,
}));

import type { SessionMetadata, SessionModelRun } from "../../src/sessionManager.ts";
import type { ModelName } from "../../src/oracle.ts";
import { performSessionRun } from "../../src/cli/sessionRunner.ts";
import {
  BrowserAutomationError,
  FileValidationError,
  OracleResponseError,
  OracleTransportError,
  runOracle,
} from "../../src/oracle.ts";
import { BrowserRunCancelledError } from "../../src/oracle/errors.ts";
import {
  runMultiModelApiSession,
  type ModelExecutionResult,
  type MultiModelRunSummary,
} from "../../src/oracle/multiModelRunner.ts";
import type { OracleResponse, RunOracleResult } from "../../src/oracle.ts";
import {
  ensureSessionArtifacts,
  runBrowserSessionExecution,
} from "../../src/browser/sessionRunner.ts";
import { sendSessionNotification } from "../../src/cli/notifier.ts";
import { getCliVersion } from "../../src/version.ts";
import { deriveModelOutputPath } from "../../src/cli/sessionRunner.ts";
import { resumeBrowserSession } from "../../src/browser/reattach.ts";

const baseSessionMeta: SessionMetadata = {
  id: "sess-1",
  createdAt: "2025-01-01T00:00:00Z",
  status: "pending",
  options: {},
};

const baseRunOptions = {
  prompt: "Hello",
  model: "gpt-5.2-pro" as const,
};

const log = vi.fn();
const write = vi.fn((_text: string) => true);
const cliVersion = getCliVersion();
const originalTty = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");

async function withExactEnv<T>(
  updates: Record<string, string | undefined>,
  fn: () => Promise<T>,
): Promise<T> {
  const originals = new Map<string, string | undefined>();
  for (const name of Object.keys(updates)) {
    originals.set(name, process.env[name]);
    const value = updates[name];
    if (value === undefined) {
      delete process.env[name];
    } else {
      process.env[name] = value;
    }
  }
  try {
    return await fn();
  } finally {
    for (const [name, value] of originals) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
  }
}

afterEach(() => {
  vi.restoreAllMocks();
  if (originalTty) Object.defineProperty(process.stdout, "isTTY", originalTty);
  else Reflect.deleteProperty(process.stdout, "isTTY");
});

beforeEach(() => {
  vi.clearAllMocks();
  for (const mock of Object.values(sessionStoreMock)) mock.mockReset();
  vi.mocked(runMultiModelApiSession).mockReset();
  vi.mocked(resumeBrowserSession).mockReset();
  vi.mocked(runBrowserSessionExecution).mockReset();
  vi.mocked(ensureSessionArtifacts).mockReset();
  vi.mocked(ensureSessionArtifacts).mockImplementation(
    async ({ existingArtifacts }) => existingArtifacts,
  );
  vi.mocked(runMultiModelApiSession).mockResolvedValue({
    fulfilled: [],
    rejected: [],
    elapsedMs: 0,
  });
  sessionStoreMock.createLogWriter.mockReturnValue({
    logLine: vi.fn(),
    writeChunk: vi.fn(),
    stream: { end: vi.fn() },
  });
  sessionStoreMock.readModelLog.mockResolvedValue("model log body");
  sessionStoreMock.sessionsDir.mockReturnValue("/tmp/.oracle/sessions");
  sessionStoreMock.getPaths.mockResolvedValue({ log: "/tmp/.oracle/sessions/sess-1/output.log" });
  vi.spyOn(fsPromises, "mkdir").mockResolvedValue(undefined);
  vi.spyOn(fsPromises, "writeFile").mockResolvedValue(undefined);
  vi.spyOn(fsPromises, "appendFile").mockResolvedValue(undefined);
  vi.spyOn(fsPromises, "copyFile").mockResolvedValue(undefined);
});

describe("performSessionRun", () => {
  test("completes API sessions and records usage", async () => {
    const liveResult: RunOracleResult = {
      mode: "live",
      usage: { inputTokens: 10, outputTokens: 20, reasoningTokens: 0, totalTokens: 30 },
      elapsedMs: 1234,
      response: { id: "resp", usage: {}, output: [] },
    };
    vi.mocked(runOracle).mockResolvedValue(liveResult);

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(sessionStoreMock.updateSession).toHaveBeenCalledTimes(2);
    expect(vi.mocked(runOracle)).toHaveBeenCalled();
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "completed",
      usage: { totalTokens: 30 },
      response: expect.objectContaining({ responseId: expect.any(String) }),
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "running" }),
    );
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "completed" }),
    );
    expect(vi.mocked(sendSessionNotification)).toHaveBeenCalled();
    expect(sessionStoreMock.updateSession.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      vi.mocked(sendSessionNotification).mock.invocationCallOrder.at(-1) ?? 0,
    );
  });

  test("writes final assistant output to disk for single-model runs", async () => {
    const liveResult: RunOracleResult = {
      mode: "live",
      usage: { inputTokens: 1, outputTokens: 2, reasoningTokens: 0, totalTokens: 3 },
      elapsedMs: 500,
      response: {
        id: "resp",
        usage: {},
        output: [{ type: "message", content: [{ type: "output_text", text: "Saved text" }] }],
      },
    };
    vi.mocked(runOracle).mockResolvedValue(liveResult);

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: { ...baseRunOptions, writeOutputPath: "/tmp/out.md" },
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    const writeCalls = (fsPromises.writeFile as unknown as { mock: { calls: unknown[][] } }).mock
      .calls;
    const expectedPath = path.resolve("/tmp/out.md");
    expect(writeCalls).toContainEqual([
      expectedPath,
      expect.stringContaining("Saved text\n"),
      "utf8",
    ]);
    expect(sessionStoreMock.updateSession.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      vi.mocked(fsPromises.writeFile).mock.invocationCallOrder.at(-1) ?? 0,
    );
    const logLines = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logLines).toContain("Saved assistant output");
  });

  test.each([true, false])(
    "replays each model once and keeps OSC only for a TTY (tty=%s)",
    async (tty) => {
      process.stdout.isTTY = tty;
      vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const progress = "\u001b]9;4;3;;Waiting for API\u001b\\";
      const models = ["gpt-5.1", "gemini-3-pro"];
      const fulfilled: ModelExecutionResult[] = models.map((model) => ({
        model,
        usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
        answerText: "fallback",
        logPath: model,
      }));
      sessionStoreMock.readModelLog.mockImplementation(
        async (_id, model) => progress + "from " + model,
      );

      vi.mocked(runMultiModelApiSession).mockImplementation(async ({ onModelDone }) => {
        if (tty) {
          expect(onModelDone).toBeDefined();
          await onModelDone?.(fulfilled[1]);
          expect(write).toHaveBeenCalledExactlyOnceWith(progress + "from gemini-3-pro");
          await onModelDone?.(fulfilled[0]);
        } else {
          expect(onModelDone).toBeUndefined();
          expect(write).not.toHaveBeenCalled();
        }
        return { fulfilled, rejected: [], elapsedMs: 1000 };
      });

      await performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: { ...baseRunOptions, models, renderPlain: true },
        mode: "api",
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      });

      const order = tty ? [models[1], models[0]] : models;
      expect(write.mock.calls).toEqual(
        order.map((model) => [(tty ? progress : "") + "from " + model]),
      );
    },
  );

  test("writes per-model outputs during multi-model runs when writeOutputPath provided", async () => {
    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.2-pro" as ModelName,
          usage: {
            inputTokens: 1,
            outputTokens: 2,
            reasoningTokens: 0,
            totalTokens: 3,
            cost: 0.01,
          },
          answerText: "pro answer",
          logPath: "log-pro",
        },
        {
          model: "gemini-3-pro" as ModelName,
          usage: {
            inputTokens: 1,
            outputTokens: 2,
            reasoningTokens: 0,
            totalTokens: 3,
            cost: 0.02,
          },
          answerText: "gemini answer",
          logPath: "log-gemini",
        },
      ],
      rejected: [],
      elapsedMs: 1200,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    await performSessionRun({
      sessionMeta: {
        ...baseSessionMeta,
        models: [
          { model: "gpt-5.2-pro", status: "pending" } as SessionModelRun,
          { model: "gemini-3-pro", status: "pending" } as SessionModelRun,
        ],
      },
      runOptions: {
        ...baseRunOptions,
        models: ["gpt-5.2-pro", "gemini-3-pro"],
        writeOutputPath: "/tmp/out.md",
      },
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    const writeCalls = (fsPromises.writeFile as unknown as { mock: { calls: unknown[][] } }).mock
      .calls;
    const expectedProPath = path.resolve("/tmp/out.gpt-5.2-pro.md");
    const expectedGeminiPath = path.resolve("/tmp/out.gemini-3-pro.md");
    const expectedManifestPath = path.resolve("/tmp/out.oracle.json");
    expect(writeCalls).toContainEqual([
      expectedProPath,
      expect.stringContaining("pro answer\n"),
      "utf8",
    ]);
    expect(writeCalls).toContainEqual([
      expectedGeminiPath,
      expect.stringContaining("gemini answer\n"),
      "utf8",
    ]);
    const manifestCall = writeCalls.find((call) => call[0] === expectedManifestPath);
    expect(manifestCall).toBeDefined();
    const manifest = JSON.parse(manifestCall?.[1] as string);
    expect(manifest).toMatchObject({
      version: 1,
      sessionId: "sess-1",
      status: "completed",
      outputBasePath: path.resolve("/tmp/out.md"),
      models: [
        {
          model: "gpt-5.2-pro",
          status: "completed",
          outputPath: expectedProPath,
          logPath: "log-pro",
          usage: { totalTokens: 3 },
        },
        {
          model: "gemini-3-pro",
          status: "completed",
          outputPath: expectedGeminiPath,
          logPath: "log-gemini",
          usage: { totalTokens: 3 },
        },
      ],
    });
    const logLines = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logLines).toContain("Saved outputs:");
    expect(logLines).toContain(`gpt-5.2-pro -> ${expectedProPath}`);
    expect(logLines).toContain(`Output manifest: ${expectedManifestPath}`);
    expect(logLines).toContain("Run logs:");
    expect(logLines).toContain("gemini-3-pro -> log-gemini");
  });

  test("prints one aggregate header and colored summary for multi-model runs", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" } as SessionModelRun,
        { model: "gemini-3-pro", status: "running" } as SessionModelRun,
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\nfrom model");

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true as unknown as boolean);
    process.stdout.isTTY = false;

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: {
            inputTokens: 10,
            outputTokens: 20,
            reasoningTokens: 0,
            totalTokens: 30,
            cost: 0.01,
          },
          answerText: "ans-gpt",
          logPath: "log-gpt",
        },
        {
          model: "gemini-3-pro" as ModelName,
          usage: {
            inputTokens: 5,
            outputTokens: 5,
            reasoningTokens: 0,
            totalTokens: 10,
            cost: 0.02,
          },
          answerText: "ans-gemini",
          logPath: "log-gemini",
        },
      ],
      rejected: [],
      elapsedMs: 1234,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    await performSessionRun({
      sessionMeta,
      runOptions: { ...baseRunOptions, models: ["gpt-5.1", "gemini-3-pro"] },
      mode: "api",
      cwd: "/tmp",
      log: logSpy,
      write: writeSpy,
      version: cliVersion,
    });

    const logsCombined = logSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("Calling gpt-5.1, gemini-3-pro");
    expect((logsCombined.match(/Calling gpt-5.1/g) ?? []).length).toBe(1);
    expect((logsCombined.match(/Tip: no files attached/g) ?? []).length).toBe(1);
    expect(
      (logsCombined.match(/Tip: brief prompts often yield generic answers/g) ?? []).length,
    ).toBe(1);
    expect(logsCombined).toContain("2/2 models");
    expect(logsCombined).toContain("↑");
    expect(logsCombined).toContain("↓");
    expect(logsCombined).toContain("Δ");

    writeSpy.mockRestore();
    logSpy.mockRestore();
  });

  test("uses warning color when some models fail", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" },
        { model: "gemini-3-pro", status: "running" },
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\npartial");

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true as unknown as boolean);
    process.stdout.isTTY = false;

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ok",
          logPath: "log-ok",
        },
      ],
      rejected: [{ model: "gemini-3-pro" as ModelName, reason: new Error("boom") }],
      elapsedMs: 500,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    await expect(
      performSessionRun({
        sessionMeta,
        runOptions: { ...baseRunOptions, models: ["gpt-5.1", "gemini-3-pro"] },
        mode: "api",
        cwd: "/tmp",
        log: logSpy,
        write: writeSpy,
        version: cliVersion,
      }),
    ).rejects.toThrow("boom");

    const logsCombined = logSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("Calling gpt-5.1, gemini-3-pro");
    expect(logsCombined).toContain("1/2 models");
    expect(logsCombined).toContain("Multi-model result: partial success, 1/2 succeeded");
    expect(logsCombined).toContain("Failures:");
    expect(logsCombined).toContain("gemini-3-pro: boom");

    writeSpy.mockRestore();
    logSpy.mockRestore();
  });

  test("includes billed incomplete answers in a partial panel's total", async () => {
    const usage = {
      inputTokens: 10,
      outputTokens: 5,
      reasoningTokens: 0,
      totalTokens: 15,
      cost: 0.00014,
    };
    const models = ["claude-opus-5-6", "claude-opus-5-5"];
    const sessionMeta = {
      ...baseSessionMeta,
      model: models[0],
      models: models.map((model) => ({ model, status: "running" as const })),
    };
    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\npartial");
    vi.mocked(runMultiModelApiSession).mockResolvedValue({
      fulfilled: [{ model: models[0], usage, answerText: "OK", logPath: "log-ok" }],
      rejected: [
        {
          model: models[1],
          reason: new OracleResponseError("limit", { status: "incomplete" }, usage),
        },
      ],
      elapsedMs: 10,
    });
    await performSessionRun({
      sessionMeta,
      runOptions: { ...baseRunOptions, model: models[0], models, partialMode: "ok" },
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });
    expect(sessionStoreMock.updateSession.mock.calls.at(-1)?.[1]).toMatchObject({
      status: "partial",
      usage: { totalTokens: 30, cost: 0.00028 },
    });
  });

  test("allows partial multi-model success when requested", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" },
        { model: "gemini-3-pro", status: "running" },
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\npartial");

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ok",
          logPath: "log-ok",
        },
      ],
      rejected: [{ model: "gemini-3-pro" as ModelName, reason: new Error("boom") }],
      elapsedMs: 500,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    await performSessionRun({
      sessionMeta,
      runOptions: {
        ...baseRunOptions,
        models: ["gpt-5.1", "gemini-3-pro"],
        partialMode: "ok",
      },
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({ status: "partial" });
    const logsCombined = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("Multi-model result: partial success, 1/2 succeeded");
    expect(logsCombined).toContain("Failures:");
  });

  test("prints classified provider failures with recovery hints", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" },
        { model: "claude-4.6-sonnet", status: "running" },
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\npartial");
    const providerError = new Error("invalid x-api-key: sk-ant-secret123456789");

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ok",
          logPath: "log-ok",
        },
      ],
      rejected: [
        {
          model: "claude-4.6-sonnet" as ModelName,
          reason: providerError,
        },
      ],
      elapsedMs: 500,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    await withExactEnv(
      {
        ANTHROPIC_API_KEY: "ak-native-test-key",
        OPENROUTER_API_KEY: undefined,
      },
      () =>
        performSessionRun({
          sessionMeta,
          runOptions: {
            ...baseRunOptions,
            models: ["gpt-5.1", "claude-4.6-sonnet"],
            partialMode: "ok",
          },
          mode: "api",
          cwd: "/tmp",
          log,
          write,
          version: cliVersion,
        }),
    );

    const logsCombined = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("claude-4.6-sonnet: auth failed");
    expect(logsCombined).toContain("key: ANTHROPIC_API_KEY");
    expect(logsCombined).toContain("provider said: invalid x-api-key: [redacted]");
    expect(logsCombined).toContain("fix: refresh ANTHROPIC_API_KEY");
    expect(logsCombined).toContain("oracle doctor --providers --models claude-4.6-sonnet");
    expect(logsCombined).not.toContain("sk-ant-secret123456789");
  });

  test("sanitizes rethrown provider failures when partial success is not allowed", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" },
        { model: "claude-4.6-sonnet", status: "running" },
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\npartial");
    const providerError = new Error("invalid x-api-key: sk-ant-secret123456789");

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ok",
          logPath: "log-ok",
        },
      ],
      rejected: [
        {
          model: "claude-4.6-sonnet" as ModelName,
          reason: providerError,
        },
      ],
      elapsedMs: 500,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    let thrown: unknown;
    try {
      await withExactEnv(
        {
          ANTHROPIC_API_KEY: "ak-native-test-key",
          OPENROUTER_API_KEY: undefined,
        },
        () =>
          performSessionRun({
            sessionMeta,
            runOptions: {
              ...baseRunOptions,
              models: ["gpt-5.1", "claude-4.6-sonnet"],
            },
            mode: "api",
            cwd: "/tmp",
            log,
            write,
            version: cliVersion,
          }),
      );
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toBeInstanceOf(Error);
    expect((thrown as Error).message).toContain("claude-4.6-sonnet: auth failed");
    expect((thrown as Error & { cause?: unknown }).cause).toBeUndefined();

    const logsCombined = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("ERROR: claude-4.6-sonnet: auth failed");
    expect(logsCombined).toContain("provider said: invalid x-api-key: [redacted]");
    expect(logsCombined).not.toContain("sk-ant-secret123456789");
    expect(providerError.message).toBe("invalid x-api-key: sk-ant-secret123456789");
  });

  test("preserves transport metadata when sanitizing rethrown provider failures", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [{ model: "gpt-5.2-pro", status: "running" }],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("");
    const transportError = new OracleTransportError(
      "model-unavailable",
      "The requested model does not exist for sk-secret123456789",
    );

    const summary: MultiModelRunSummary = {
      fulfilled: [],
      rejected: [
        {
          model: "gpt-5.2-pro" as ModelName,
          reason: transportError,
        },
      ],
      elapsedMs: 500,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    let thrown: unknown;
    try {
      await performSessionRun({
        sessionMeta,
        runOptions: {
          ...baseRunOptions,
          models: ["gpt-5.2-pro", "gpt-5.1"],
        },
        mode: "api",
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      });
    } catch (error) {
      thrown = error;
    }
    expect(thrown).toMatchObject({
      reason: "model-unavailable",
      message: expect.stringContaining("gpt-5.2-pro: model unavailable"),
    });
    expect((thrown as Error & { cause?: unknown }).cause).toBeUndefined();

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      transport: { reason: "model-unavailable" },
    });
    expect(finalUpdate?.errorMessage).toContain("gpt-5.2-pro: model unavailable");
    expect(finalUpdate?.errorMessage).not.toContain("sk-secret123456789");
    const logsCombined = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("Transport: model-unavailable");
    expect(logsCombined).not.toContain("sk-secret123456789");
    expect(transportError.message).toBe(
      "The requested model does not exist for sk-secret123456789",
    );
  });

  test("prints tips before the first model heading in multi-model TTY streaming", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" } as SessionModelRun,
        { model: "gemini-3-pro", status: "running" } as SessionModelRun,
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockImplementation(
      async (_sessionId: string, model: string) => `Answer for ${model}`,
    );

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true as unknown as boolean);
    process.stdout.isTTY = true;

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ans-gpt",
          logPath: "log-gpt",
        },
      ],
      rejected: [],
      elapsedMs: 321,
    };
    vi.mocked(runMultiModelApiSession).mockImplementation(async (params) => {
      if (params.onModelDone) {
        for (const entry of summary.fulfilled) {
          await params.onModelDone(entry);
        }
      }
      return summary;
    });

    await performSessionRun({
      sessionMeta,
      runOptions: { ...baseRunOptions, models: ["gpt-5.1", "gemini-3-pro"], prompt: "short" },
      mode: "api",
      cwd: "/tmp",
      log: logSpy,
      write: writeSpy,
      version: cliVersion,
    });

    const logMessages = logSpy.mock.calls.map((c) => c[0]);
    const tipIndex = logMessages.findIndex(
      (line) => typeof line === "string" && line.includes("Tip: no files attached"),
    );
    const headingIndex = logMessages.findIndex(
      (line) => typeof line === "string" && line.includes("[gpt-5.1]"),
    );
    expect(tipIndex).toBeGreaterThan(-1);
    expect(headingIndex).toBeGreaterThan(-1);
    expect(tipIndex).toBeLessThan(headingIndex);

    writeSpy.mockRestore();
    logSpy.mockRestore();
  });

  test("omits tips when files are attached and prompt is long", async () => {
    const sessionMeta = {
      ...baseSessionMeta,
      models: [
        { model: "gpt-5.1", status: "running" } as SessionModelRun,
        { model: "gemini-3-pro", status: "running" } as SessionModelRun,
      ],
    } as SessionMetadata;

    sessionStoreMock.readSession.mockResolvedValue(sessionMeta);
    sessionStoreMock.readModelLog.mockResolvedValue("Answer:\nfrom model");

    const logSpy = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const writeSpy = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true as unknown as boolean);
    process.stdout.isTTY = false;

    const tmpDir = os.tmpdir();
    const tmpFile = path.join(tmpDir, "oracle-tip.txt");
    fs.writeFileSync(tmpFile, "content");

    const summary: MultiModelRunSummary = {
      fulfilled: [
        {
          model: "gpt-5.1" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ans-gpt",
          logPath: "log-gpt",
        },
        {
          model: "gemini-3-pro" as ModelName,
          usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2, cost: 0 },
          answerText: "ans-gem",
          logPath: "log-gemini",
        },
      ],
      rejected: [],
      elapsedMs: 999,
    };
    vi.mocked(runMultiModelApiSession).mockResolvedValue(summary);

    await performSessionRun({
      sessionMeta,
      runOptions: {
        ...baseRunOptions,
        prompt: "a".repeat(100),
        file: [tmpFile],
        models: ["gpt-5.1", "gemini-3-pro"],
      },
      mode: "api",
      cwd: tmpDir,
      log: logSpy,
      write: writeSpy,
      version: cliVersion,
    });

    const logsCombined = logSpy.mock.calls.map((c) => c[0]).join("\n");
    expect(logsCombined).toContain("Calling gpt-5.1, gemini-3-pro");
    expect(logsCombined).not.toContain("Tip: no files attached");
    expect(logsCombined).not.toContain("Tip: brief prompts often yield generic answers");

    writeSpy.mockRestore();
    logSpy.mockRestore();
  }, 10_000);

  test.each([
    { reported: false, saved: false },
    { reported: undefined, saved: true },
  ])(
    "records the no-focus setting the run used (host reported $reported)",
    async ({ reported, saved }) => {
      vi.mocked(runBrowserSessionExecution).mockResolvedValue({
        usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
        elapsedMs: 1,
        runtime: {},
        answerText: "Answer",
        noFocus: reported,
      });
      await performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        // The client's own resolved setting; a remote host's report replaces it.
        browserConfig: { chromePath: null, noFocus: true },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      });
      const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
      expect(finalUpdate?.browser?.config?.noFocus).toBe(saved);
    },
  );

  test("invokes browser runner when mode is browser", async () => {
    vi.mocked(runBrowserSessionExecution).mockResolvedValue({
      usage: { inputTokens: 100, outputTokens: 50, reasoningTokens: 0, totalTokens: 150 },
      elapsedMs: 2000,
      runtime: { chromePid: 123, chromePort: 9222, userDataDir: "/tmp/profile" },
      modelSelection: {
        requestedModel: "GPT-5.5 Pro",
        resolvedLabel: "Pro",
        strategy: "select",
        status: "already-selected",
        verified: true,
        source: "chatgpt-model-picker",
        capturedAt: "2026-05-13T00:00:00.000Z",
      },
      warnings: [
        {
          code: "browser-pro-fast-large-run",
          severity: "warning",
          message: "Large browser Pro run completed quickly.",
        },
      ],
      answerText: "Answer",
      artifacts: [{ kind: "transcript", path: "/tmp/transcript.md" }],
    });

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: { ...baseRunOptions, writeOutputPath: "/tmp/browser-output.md" },
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(vi.mocked(runBrowserSessionExecution)).toHaveBeenCalled();
    expect(vi.mocked(sendSessionNotification)).toHaveBeenCalled();
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "completed",
      browser: expect.objectContaining({
        runtime: expect.objectContaining({ chromePid: 123 }),
        modelSelection: expect.objectContaining({ resolvedLabel: "Pro" }),
        warnings: [expect.objectContaining({ code: "browser-pro-fast-large-run" })],
      }),
      artifacts: [{ kind: "transcript", path: "/tmp/transcript.md" }],
    });
    expect(finalUpdate).toHaveProperty("errorMessage", undefined);
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "running" }),
    );
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "completed" }),
    );
    expect(sessionStoreMock.updateSession.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      vi.mocked(sendSessionNotification).mock.invocationCallOrder.at(-1) ?? 0,
    );
    expect(vi.mocked(sendSessionNotification).mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      (
        fsPromises.writeFile as unknown as { mock: { invocationCallOrder: number[] } }
      ).mock.invocationCallOrder.at(-1) ?? 0,
    );
  });

  test("writes browser answers to disk when writeOutputPath provided", async () => {
    vi.mocked(runBrowserSessionExecution).mockResolvedValue({
      usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 },
      elapsedMs: 500,
      runtime: { chromePid: 1, chromePort: 9222, userDataDir: "/tmp/chrome" },
      answerText: "browser answer",
    });

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: { ...baseRunOptions, writeOutputPath: "/tmp/browser-out.md" },
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    const writeCalls = (fsPromises.writeFile as unknown as { mock: { calls: unknown[][] } }).mock
      .calls;
    const expectedPath = path.resolve("/tmp/browser-out.md");
    expect(writeCalls).toContainEqual([
      expectedPath,
      expect.stringContaining("browser answer\n"),
      "utf8",
    ]);
  });

  test("preserves browser saved files beside write-output without overwriting collisions", async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "oracle-browser-output-"));
    const canonicalDir = path.join(tmpDir, "session", "artifacts");
    const outputDir = path.join(tmpDir, "output");
    const failureOutputDir = path.join(tmpDir, "failed-output");
    fs.mkdirSync(canonicalDir, { recursive: true });
    fs.mkdirSync(outputDir, { recursive: true });
    const canonicalPath = path.join(canonicalDir, "report.md");
    const canonicalBytes = Buffer.from("# Saved report\n\nAuthenticated artifact bytes.\n", "utf8");
    const sha256 = createHash("sha256").update(canonicalBytes).digest("hex");
    fs.writeFileSync(canonicalPath, canonicalBytes);
    const collidingPath = path.join(outputDir, "report.md");
    fs.writeFileSync(collidingPath, "existing file must survive\n", "utf8");

    const savedFile = {
      kind: "file" as const,
      path: canonicalPath,
      label: "report.md",
      mimeType: "text/markdown",
      sizeBytes: canonicalBytes.length,
      sourceUrl: "sandbox:/mnt/data/report.md",
      sha256,
      validation: { type: "generic" as const, ok: true },
      transfer: { status: "not-needed" as const },
      origin: { mode: "local" as const },
      url: "https://chatgpt.com/backend-api/files/report",
      sandboxUrl: "sandbox:/mnt/data/report.md",
      filename: "report.md",
    };
    vi.mocked(runBrowserSessionExecution).mockResolvedValue({
      usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 },
      elapsedMs: 500,
      runtime: { chromePid: 1, chromePort: 9222, userDataDir: "/tmp/chrome" },
      answerText: "sandbox:/mnt/data/report.md",
      artifacts: [savedFile],
      savedFiles: [savedFile],
      providerNativeCapture: {
        status: "unavailable",
        answerFidelity: "unknown",
        failure: { reason: "challenged" },
      },
      thinkingSelection: {
        requestedLevel: "pro",
        status: "switched",
        resolvedLabel: "Pro",
        verified: true,
        strictFailClosed: true,
        source: "chatgpt-thinking-picker",
        capturedAt: "2026-09-07T00:00:00Z",
      },
    });
    vi.mocked(fsPromises.mkdir).mockImplementation(async (target, options) => {
      fs.mkdirSync(target, options);
      return undefined;
    });
    vi.mocked(fsPromises.writeFile).mockImplementation(async (target, data) => {
      fs.writeFileSync(target as fs.PathLike, data as string, "utf8");
    });
    vi.mocked(fsPromises.copyFile).mockImplementation(async (source, destination, mode) => {
      fs.copyFileSync(source, destination, mode);
    });

    try {
      const answerPath = path.join(outputDir, "answer.md");
      await performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: { ...baseRunOptions, writeOutputPath: answerPath },
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: tmpDir,
        log,
        write,
        version: cliVersion,
      });

      expect(fs.readFileSync(answerPath, "utf8")).toBe("sandbox:/mnt/data/report.md\n");
      expect(fs.existsSync(path.join(outputDir, "report-2.md"))).toBe(false);
      expect(fsPromises.copyFile).not.toHaveBeenCalled();

      await performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: { ...baseRunOptions, writeOutputPath: answerPath, writeArtifacts: true },
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: tmpDir,
        log,
        write,
        version: cliVersion,
      });

      const adjacentPath = path.join(outputDir, "report-2.md");
      expect(fs.readFileSync(answerPath, "utf8")).toBe("sandbox:/mnt/data/report.md\n");
      expect(fs.readFileSync(canonicalPath)).toEqual(canonicalBytes);
      expect(fs.readFileSync(collidingPath, "utf8")).toBe("existing file must survive\n");
      expect(fs.readFileSync(adjacentPath)).toEqual(canonicalBytes);
      expect(createHash("sha256").update(fs.readFileSync(adjacentPath)).digest("hex")).toBe(sha256);

      const successUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
      expect(successUpdate).toMatchObject({
        status: "completed",
        browser: {
          thinkingSelection: { requestedLevel: "pro", verified: true },
          providerNativeCapture: {
            status: "unavailable",
            answerFidelity: "unknown",
            failure: { reason: "challenged" },
          },
        },
        artifacts: expect.arrayContaining([
          expect.objectContaining({ path: canonicalPath, sha256 }),
          expect.objectContaining({ path: adjacentPath, sha256, sizeBytes: canonicalBytes.length }),
        ]),
      });
      expect(log.mock.calls.map((call) => call[0]).join("\n")).toContain(
        `Saved write-output file artifact to ${adjacentPath} sha256=${sha256}`,
      );

      const copyError = Object.assign(new Error("simulated copy failure"), { code: "EIO" });
      vi.mocked(fsPromises.copyFile).mockRejectedValueOnce(copyError);
      const failureAnswerPath = path.join(failureOutputDir, "answer.md");
      await performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: { ...baseRunOptions, writeOutputPath: failureAnswerPath, writeArtifacts: true },
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: tmpDir,
        log,
        write,
        version: cliVersion,
      });

      expect(fs.readFileSync(failureAnswerPath, "utf8")).toBe("sandbox:/mnt/data/report.md\n");
      expect(fs.existsSync(path.join(failureOutputDir, "report.md"))).toBe(false);
      expect(fs.readFileSync(canonicalPath)).toEqual(canonicalBytes);
      const failureUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
      expect(failureUpdate).toMatchObject({
        status: "completed",
        browser: {
          thinkingSelection: { requestedLevel: "pro", verified: true },
          warnings: [
            expect.objectContaining({
              code: "browser-output-artifact-copy-failed",
              message: expect.stringContaining("simulated copy failure"),
            }),
          ],
        },
        artifacts: [expect.objectContaining({ path: canonicalPath, sha256 })],
      });
      expect(log.mock.calls.map((call) => call[0]).join("\n")).toContain(
        `Failed to copy saved file artifact ${canonicalPath}`,
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test("write-output failures warn but keep session successful", async () => {
    const liveResult: RunOracleResult = {
      mode: "live",
      usage: { inputTokens: 5, outputTokens: 5, reasoningTokens: 0, totalTokens: 10 },
      elapsedMs: 300,
      response: {
        id: "resp",
        usage: {},
        output: [{ type: "message", content: [{ type: "output_text", text: "content" }] }],
      },
    };
    vi.mocked(runOracle).mockResolvedValue(liveResult);
    vi.mocked(fsPromises.writeFile).mockRejectedValueOnce(
      Object.assign(new Error("EACCES"), { code: "EACCES" }),
    );
    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: { ...baseRunOptions, writeOutputPath: "/tmp/out.md" },
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({ status: "completed" });
    const logLines = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logLines).toContain("write-output fallback");
    expect(vi.mocked(fsPromises.writeFile).mock.calls).toEqual([
      [path.resolve("/tmp/out.md"), "content\n", "utf8"],
      [path.join(process.cwd(), "out.fallback.md"), "content\n", "utf8"],
    ]);
  });

  test("refuses to write inside session storage path", async () => {
    const sessionsDir = sessionStoreMock.sessionsDir();
    const liveResult: RunOracleResult = {
      mode: "live",
      usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
      elapsedMs: 100,
      response: {
        id: "resp",
        usage: {},
        output: [{ type: "message", content: [{ type: "output_text", text: "blocked" }] }],
      },
    };
    vi.mocked(runOracle).mockResolvedValue(liveResult);

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: { ...baseRunOptions, writeOutputPath: path.join(sessionsDir, "out.md") },
      mode: "api",
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(fsPromises.writeFile).not.toHaveBeenCalled();
    const logLines = log.mock.calls.map((c) => c[0]).join("\n");
    expect(logLines).toContain("refusing to write inside session storage");
  });

  test("deriveModelOutputPath appends model when base has no extension", () => {
    const result = deriveModelOutputPath("/tmp/out", "gpt-5.2-pro");
    const expected = path.join(path.dirname("/tmp/out"), "out.gpt-5.2-pro");
    expect(result).toBe(expected);
  });

  test.each([null, "previous-turn-fingerprint"])(
    "preserves pending fingerprint state after preparation fails (previous: %s)",
    async (submittedPromptHash) => {
      vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(
        new BrowserAutomationError("preparation failed", { stage: "execute-browser" }),
      );
      const sessionMeta = {
        ...baseSessionMeta,
        browser: {
          config: { desiredModel: "Old Pro" },
          runtime: {
            submittedPromptHash,
            promptSubmitted: true,
            tabUrl: "https://chatgpt.com/c/old",
          },
          modelSelection: {
            requestedModel: "Old Pro",
            resolvedLabel: "Old Pro",
            strategy: "select" as const,
            status: "already-selected" as const,
            verified: true,
            source: "chatgpt-model-picker" as const,
            capturedAt: "2026-07-02T00:00:00.000Z",
          },
        },
      };

      await expect(
        performSessionRun({
          sessionMeta,
          runOptions: baseRunOptions,
          mode: "browser",
          browserConfig: { chromePath: null },
          cwd: "/tmp",
          log,
          write,
          version: cliVersion,
        }),
      ).rejects.toThrow("preparation failed");

      const updates = sessionStoreMock.updateSession.mock.calls;
      expect(updates[0]?.[1]?.status).toBe("running");
      expect(updates.at(-1)?.[1]?.status).toBe("error");
      for (const update of [updates[0]?.[1], updates.at(-1)?.[1]]) {
        expect(update?.browser).toEqual({
          config: { chromePath: null },
          runtime: { submittedPromptHash: null },
        });
      }
    },
  );

  test("records metadata when browser automation fails", async () => {
    const automationError = new BrowserAutomationError("automation failed", {
      stage: "execute-browser",
    });
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);
    const staleSessionMeta = {
      ...baseSessionMeta,
      browser: {
        config: { desiredModel: "Old Pro" },
        runtime: { promptSubmitted: true, tabUrl: "https://chatgpt.com/c/old" },
        modelSelection: {
          requestedModel: "Old Pro",
          resolvedLabel: "Old Pro",
          strategy: "select" as const,
          status: "already-selected" as const,
          verified: true,
          source: "chatgpt-model-picker" as const,
          capturedAt: "2026-07-02T00:00:00.000Z",
        },
      },
    };

    await expect(
      performSessionRun({
        sessionMeta: staleSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("automation failed");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      errorMessage: "automation failed",
      browser: expect.objectContaining({ config: expect.any(Object) }),
    });
    expect(finalUpdate?.browser?.runtime).toBeUndefined();
    expect(finalUpdate?.browser).not.toHaveProperty("modelSelection");
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "error" }),
    );
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).not.toContain("Next steps (browser fallback)");
    expect(logLines).not.toContain("--engine api");
    expect(logLines).not.toContain("This run did not return cleanly");
  });

  test("records browser cancellation truthfully for the session and model", async () => {
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(new BrowserRunCancelledError());

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow(BrowserRunCancelledError);

    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "cancelled", completedAt: expect.any(String) }),
    );
    expect(sessionStoreMock.updateSession).toHaveBeenCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({
        status: "cancelled",
        completedAt: expect.any(String),
        response: { status: "cancelled" },
      }),
    );
  });

  test("cancellation during normal browser output persistence cannot commit completion", async () => {
    const cancellation = new AbortController();
    vi.mocked(runBrowserSessionExecution).mockResolvedValueOnce({
      usage: { inputTokens: 1, outputTokens: 1, reasoningTokens: 0, totalTokens: 2 },
      elapsedMs: 10,
      runtime: { chromePort: 9222 },
      answerText: "answer",
    });
    let finishOutput!: () => void;
    vi.mocked(fsPromises.writeFile).mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finishOutput = resolve;
        }),
    );

    const execution = performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: { ...baseRunOptions, writeOutputPath: "/tmp/browser-cancelled.md" },
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
      signal: cancellation.signal,
    });
    await vi.waitFor(() => expect(fsPromises.writeFile).toHaveBeenCalledOnce());
    cancellation.abort();
    finishOutput();

    await expect(execution).rejects.toThrow(BrowserRunCancelledError);
    expect(sessionStoreMock.updateSession).toHaveBeenLastCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "cancelled" }),
    );
    expect(sessionStoreMock.updateSession).not.toHaveBeenCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "completed" }),
    );
  });

  test("cancels during an auto-reattach delay without starting recovery", async () => {
    const cancellation = new AbortController();
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(
      new BrowserAutomationError("recoverable disconnect", {
        stage: "connection-lost",
        recoverableDisconnect: true,
        runtime: {
          chromePort: 9222,
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
      }),
    );

    const execution = performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: {
        chromePath: null,
        autoReattachDelayMs: 60_000,
        autoReattachIntervalMs: 1_000,
      },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
      signal: cancellation.signal,
    });
    await vi.waitFor(() =>
      expect(log).toHaveBeenCalledWith(expect.stringContaining("Auto-reattach starting")),
    );
    cancellation.abort();

    await expect(execution).rejects.toThrow(BrowserRunCancelledError);
    expect(vi.mocked(resumeBrowserSession)).not.toHaveBeenCalled();
    expect(sessionStoreMock.updateSession).toHaveBeenCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "cancelled" }),
    );
  });

  test("cancellation interrupts an active auto-reattach attempt", async () => {
    const cancellation = new AbortController();
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(
      new BrowserAutomationError("recoverable disconnect", {
        stage: "connection-lost",
        recoverableDisconnect: true,
        runtime: {
          chromePort: 9222,
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
      }),
    );
    vi.mocked(resumeBrowserSession).mockImplementationOnce(() => new Promise(() => undefined));

    const execution = performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
      signal: cancellation.signal,
    });
    await vi.waitFor(() => expect(resumeBrowserSession).toHaveBeenCalledTimes(1));
    cancellation.abort();

    await expect(execution).rejects.toThrow(BrowserRunCancelledError);
    expect(sessionStoreMock.updateSession).toHaveBeenLastCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "cancelled" }),
    );
    expect(sessionStoreMock.updateSession).not.toHaveBeenCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "completed" }),
    );
  });

  test("cancellation during recovered artifact persistence cannot commit completion", async () => {
    const cancellation = new AbortController();
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(
      new BrowserAutomationError("recoverable disconnect", {
        stage: "connection-lost",
        recoverableDisconnect: true,
        runtime: {
          chromePort: 9222,
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
      }),
    );
    vi.mocked(resumeBrowserSession).mockResolvedValueOnce({
      answerText: "recovered answer",
      answerMarkdown: "recovered answer",
    });
    let finishArtifacts!: (value: []) => void;
    vi.mocked(ensureSessionArtifacts).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishArtifacts = resolve;
        }),
    );

    const execution = performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
      signal: cancellation.signal,
    });
    await vi.waitFor(() => expect(ensureSessionArtifacts).toHaveBeenCalledOnce());
    cancellation.abort();
    finishArtifacts([]);

    await expect(execution).rejects.toThrow(BrowserRunCancelledError);
    expect(sessionStoreMock.updateSession).toHaveBeenLastCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "cancelled" }),
    );
    expect(sessionStoreMock.updateSession).not.toHaveBeenCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "completed" }),
    );
  });

  test("recovery completion remains terminal once its final session write begins", async () => {
    const cancellation = new AbortController();
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(
      new BrowserAutomationError("recoverable disconnect", {
        stage: "connection-lost",
        recoverableDisconnect: true,
        runtime: {
          chromePort: 9222,
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
      }),
    );
    vi.mocked(resumeBrowserSession).mockResolvedValueOnce({
      answerText: "recovered answer",
      answerMarkdown: "recovered answer",
    });
    let completionStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      completionStarted = resolve;
    });
    let finishCompletion!: () => void;
    sessionStoreMock.updateSession.mockImplementation((_id, patch) => {
      if (patch.status !== "completed") return Promise.resolve();
      completionStarted();
      return new Promise<void>((resolve) => {
        finishCompletion = resolve;
      });
    });

    const execution = performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
      signal: cancellation.signal,
    });
    await started;
    cancellation.abort();
    finishCompletion();

    await expect(execution).resolves.toBeUndefined();
    expect(sessionStoreMock.updateSession).not.toHaveBeenCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "cancelled" }),
    );
    expect(sessionStoreMock.updateSession).toHaveBeenLastCalledWith(
      baseSessionMeta.id,
      expect.objectContaining({ status: "completed" }),
    );
  });

  test("preserves persisted runtime hints when browser automation fails without runtime details", async () => {
    const automationError = new BrowserAutomationError(
      "Prompt did not appear in conversation before timeout (send may have failed)",
      { stage: "submit-prompt", code: "prompt-commit-timeout" },
    );
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async (_args, deps) => {
      // Simulate the runtime hint emitted right after the send click,
      // before commit verification fails.
      await (
        deps as {
          persistRuntimeHint?: (
            runtime: Record<string, unknown>,
            modelSelection?: Record<string, unknown>,
          ) => Promise<void>;
        }
      ).persistRuntimeHint?.(
        {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
        {
          requestedModel: "Pro",
          resolvedLabel: "Pro",
          strategy: "select",
          status: "already-selected",
          verified: true,
          source: "chatgpt-model-picker",
          capturedAt: "2026-07-03T00:00:00.000Z",
        },
      );
      throw automationError;
    });

    await expect(
      performSessionRun({
        sessionMeta: { ...baseSessionMeta },
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow(/prompt did not appear/i);

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      browser: expect.objectContaining({
        config: expect.any(Object),
        runtime: expect.objectContaining({
          promptSubmitted: true,
          tabUrl: "https://chatgpt.com/c/demo",
        }),
        modelSelection: expect.objectContaining({ resolvedLabel: "Pro", verified: true }),
      }),
      error: expect.objectContaining({
        details: expect.objectContaining({ code: "prompt-commit-timeout" }),
      }),
    });
  });

  test("keeps session running when browser connection is lost", async () => {
    const automationError = new BrowserAutomationError(
      "Chrome DevTools client disconnected before oracle finished; the browser target appears still alive.",
      {
        stage: "connection-lost",
        recoverableDisconnect: true,
        disconnectCause: "cdp-client-disconnect",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async (_args, deps) => {
      await deps?.persistRuntimeHint?.(
        {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
        {
          requestedModel: "Pro",
          resolvedLabel: "Pro",
          strategy: "select",
          status: "already-selected",
          verified: true,
          source: "chatgpt-model-picker",
          capturedAt: "2026-07-03T00:00:00.000Z",
        },
      );
      throw automationError;
    });
    vi.mocked(resumeBrowserSession).mockRejectedValueOnce(new Error("target not ready"));

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(vi.mocked(resumeBrowserSession)).toHaveBeenCalledTimes(1);
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "running",
      response: { status: "running", incompleteReason: "chrome-disconnected" },
      browser: expect.objectContaining({
        runtime: expect.objectContaining({ chromePort: 9222 }),
        modelSelection: expect.objectContaining({ resolvedLabel: "Pro", verified: true }),
      }),
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "running" }),
    );
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain(
      "Chrome disconnected before completion; keeping session running for reattach.",
    );
    expect(logLines).toContain("oracle session sess-1 --render");
    expect(logLines).toContain("Auto-reattach attempt 1");
  });

  test("skips auto-reattach when disconnect is classified non-recoverable", async () => {
    const automationError = new BrowserAutomationError(
      "Chrome window closed before oracle finished. Please keep it open until completion.",
      {
        stage: "connection-lost",
        recoverableDisconnect: false,
        disconnectCause: "chrome-closed",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async () => {
      throw automationError;
    });

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(vi.mocked(resumeBrowserSession)).not.toHaveBeenCalled();
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain("Skipping auto-reattach: disconnect classified as non-recoverable.");
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "running",
      response: { status: "running", incompleteReason: "chrome-disconnected" },
    });
  });

  test("connection-loss recovery is one-shot by default (no infinite retry loop)", async () => {
    const automationError = new BrowserAutomationError(
      "Chrome DevTools client disconnected before oracle finished; the browser target appears still alive.",
      {
        stage: "connection-lost",
        recoverableDisconnect: true,
        disconnectCause: "cdp-client-disconnect",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          chromeTargetId: "TARGET-1",
          promptSubmitted: true,
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async () => {
      throw automationError;
    });
    vi.mocked(resumeBrowserSession).mockRejectedValueOnce(new Error("target not ready yet"));

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(vi.mocked(resumeBrowserSession)).toHaveBeenCalledTimes(1);
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain("Auto-reattach will try up to 1 attempt(s).");
    expect(logLines).toContain("Auto-reattach stopped after 1 attempt(s)");
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "running",
      response: { status: "running", incompleteReason: "chrome-disconnected" },
    });
  });

  test("auto-reattaches after connection loss and marks session completed", async () => {
    const automationError = new BrowserAutomationError(
      "Chrome DevTools client disconnected before oracle finished; the browser target appears still alive.",
      {
        stage: "connection-lost",
        recoverableDisconnect: true,
        disconnectCause: "cdp-client-disconnect",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          chromeTargetId: "TARGET-1",
          promptSubmitted: true,
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async (_args, deps) => {
      await deps?.persistRuntimeHint?.(
        {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          chromeTargetId: "TARGET-1",
          promptSubmitted: true,
        },
        {
          requestedModel: "Pro",
          resolvedLabel: "Pro",
          strategy: "select",
          status: "already-selected",
          verified: true,
          source: "chatgpt-model-picker",
          capturedAt: "2026-07-03T00:00:00.000Z",
        },
      );
      throw automationError;
    });
    vi.mocked(resumeBrowserSession).mockResolvedValueOnce({
      answerText: "recovered answer",
      answerMarkdown: "recovered **answer**",
    });
    vi.mocked(ensureSessionArtifacts).mockResolvedValueOnce([
      { kind: "transcript", path: "/tmp/transcript.md" },
    ]);

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(vi.mocked(resumeBrowserSession)).toHaveBeenCalledTimes(1);
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "completed",
      response: { status: "completed" },
    });
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain("Auto-reattach succeeded; session marked completed.");
  });

  test("marks copied-profile connection loss as non-reattachable", async () => {
    const automationError = new BrowserAutomationError(
      "Chrome window closed before oracle finished.",
      {
        stage: "connection-lost",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null, copyProfileSource: "/tmp/source-profile" },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("Chrome window closed");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({ status: "error" });
    expect(finalUpdate?.browser?.runtime).toBeUndefined();
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "error" }),
    );
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).not.toContain("keeping session running for reattach");
    expect(logLines).not.toContain("oracle session sess-1 --render");
  });

  test("marks early browser disconnect as error before a conversation exists", async () => {
    const automationError = new BrowserAutomationError(
      "Chrome window closed before oracle reached the composer.",
      {
        stage: "connection-lost",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/",
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow(/Chrome window closed/);

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      response: { status: "error", incompleteReason: "chrome-disconnected" },
      browser: expect.objectContaining({ runtime: expect.objectContaining({ chromePort: 9222 }) }),
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({
        status: "error",
        response: { status: "error", incompleteReason: "chrome-disconnected" },
      }),
    );
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain(
      "Chrome disconnected before a ChatGPT conversation was created; marking session error.",
    );
    expect(logLines).not.toContain("oracle session sess-1 --render");
  });

  test("marks browser capture incomplete when assistant response times out", async () => {
    const automationError = new BrowserAutomationError(
      "ChatGPT displayed a rate-limit warning while waiting for the assistant: Too many requests.",
      {
        stage: "assistant-timeout",
        code: "chatgpt-ui-warning",
        uiWarning: {
          type: "rate_limit",
          message: "Too many requests.",
        },
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
        },
        diagnostics: {
          domPath: "/tmp/.oracle/sessions/sess-1/artifacts/assistant-timeout.dom.json",
          screenshotPath: "/tmp/.oracle/sessions/sess-1/artifacts/assistant-timeout.png",
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async (_args, deps) => {
      await deps?.persistRuntimeHint?.(
        {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
        {
          requestedModel: "Pro",
          resolvedLabel: "Pro",
          strategy: "select",
          status: "already-selected",
          verified: true,
          source: "chatgpt-model-picker",
          capturedAt: "2026-07-03T00:00:00.000Z",
        },
      );
      throw automationError;
    });

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: { chromePath: null },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      response: { status: "incomplete", incompleteReason: "incomplete-capture" },
      browser: expect.objectContaining({
        runtime: expect.objectContaining({ chromePort: 9222 }),
        modelSelection: expect.objectContaining({ resolvedLabel: "Pro", verified: true }),
      }),
      error: expect.objectContaining({
        details: expect.objectContaining({
          code: "chatgpt-ui-warning",
          uiWarning: {
            type: "rate_limit",
            message: "Too many requests.",
          },
          diagnostics: expect.objectContaining({
            domPath: "/tmp/.oracle/sessions/sess-1/artifacts/assistant-timeout.dom.json",
            screenshotPath: "/tmp/.oracle/sessions/sess-1/artifacts/assistant-timeout.png",
          }),
        }),
      }),
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({
        status: "error",
        response: { status: "incomplete", incompleteReason: "incomplete-capture" },
        error: expect.objectContaining({
          details: expect.objectContaining({
            diagnostics: expect.objectContaining({
              domPath: "/tmp/.oracle/sessions/sess-1/artifacts/assistant-timeout.dom.json",
              screenshotPath: "/tmp/.oracle/sessions/sess-1/artifacts/assistant-timeout.png",
            }),
          }),
        }),
      }),
    );
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain(
      "ERROR: ChatGPT displayed a rate-limit warning while waiting for the assistant: Too many requests.",
    );
    expect(logLines).toContain(
      "Assistant response timed out; marking capture incomplete for reattach.",
    );
    expect(logLines).toContain("oracle session sess-1 --render");
  });

  test("records runtime and guidance when cloudflare challenge is detected", async () => {
    const automationError = new BrowserAutomationError(
      "Cloudflare challenge detected. Complete the “Just a moment…” check in the open browser, then rerun.",
      {
        stage: "cloudflare-challenge",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          userDataDir: "/tmp/oracle-browser-profile",
        },
        reuseProfileHint:
          'oracle --engine browser --browser-manual-login --browser-manual-login-profile-dir "/tmp/oracle-browser-profile"',
      },
    );
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("Cloudflare challenge detected");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      browser: expect.objectContaining({
        config: expect.any(Object),
        runtime: expect.objectContaining({
          chromePort: 9222,
          userDataDir: "/tmp/oracle-browser-profile",
        }),
      }),
      error: expect.objectContaining({
        category: "browser-automation",
        details: expect.objectContaining({ stage: "cloudflare-challenge" }),
      }),
    });
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain(
      "Cloudflare challenge detected; browser left running so you can complete the check.",
    );
    expect(logLines).toContain(
      "Reuse this browser profile with: oracle --engine browser --browser-manual-login",
    );
    expect(logLines).not.toContain("oracle session sess-1 --render");
  });

  test("does not advertise reattach for a removed copied profile after Cloudflare", async () => {
    const automationError = new BrowserAutomationError(
      "Cloudflare challenge detected. Copy-profile runs cannot be retained.",
      {
        stage: "cloudflare-challenge",
        reattachable: false,
      },
    );
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: { chromePath: null, copyProfileSource: "/tmp/source-profile" },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("Copy-profile runs cannot be retained");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate?.browser?.runtime).toBeUndefined();
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).toContain("Cloudflare challenge detected; copied profile closed and removed.");
    expect(logLines).not.toContain("browser left running");
    expect(logLines).not.toContain("oracle session sess-1 --render");
  });

  test("does not auto-reattach after a copied-profile assistant timeout", async () => {
    const automationError = new BrowserAutomationError("assistant timed out", {
      stage: "assistant-timeout",
      reattachable: false,
    });
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: {
          chromePath: null,
          copyProfileSource: "/tmp/source-profile",
          autoReattachIntervalMs: 100,
        },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("assistant timed out");

    expect(resumeBrowserSession).not.toHaveBeenCalled();
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate?.browser?.runtime).toBeUndefined();
    const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
    expect(logLines).not.toContain("capture incomplete for reattach");
    expect(logLines).not.toContain("oracle session sess-1 --render");
  });

  test("auto-reattaches after assistant timeout when configured", async () => {
    const automationError = new BrowserAutomationError("assistant timed out", {
      stage: "assistant-timeout",
      runtime: { chromePort: 9222, chromeHost: "127.0.0.1", tabUrl: "https://chatgpt.com/c/demo" },
    });
    vi.mocked(runBrowserSessionExecution).mockImplementationOnce(async (_args, deps) => {
      await deps?.persistRuntimeHint?.(
        {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
          promptSubmitted: true,
        },
        {
          requestedModel: "Pro",
          resolvedLabel: "Pro",
          strategy: "select",
          status: "already-selected",
          verified: true,
          source: "chatgpt-model-picker",
          capturedAt: "2026-07-03T00:00:00.000Z",
        },
      );
      throw automationError;
    });
    vi.mocked(resumeBrowserSession).mockResolvedValue({
      answerText: "ok text",
      answerMarkdown: "ok markdown",
    });
    vi.mocked(ensureSessionArtifacts).mockResolvedValue([
      { kind: "transcript", path: "/tmp/transcript.md" },
      { kind: "deep-research-report", path: "/tmp/deep-research-report.md" },
    ]);

    await performSessionRun({
      sessionMeta: baseSessionMeta,
      runOptions: baseRunOptions,
      mode: "browser",
      browserConfig: {
        chromePath: null,
        autoReattachDelayMs: 0,
        autoReattachIntervalMs: 1000,
        autoReattachTimeoutMs: 1000,
      },
      cwd: "/tmp",
      log,
      write,
      version: cliVersion,
    });

    expect(vi.mocked(resumeBrowserSession)).toHaveBeenCalled();
    expect(vi.mocked(ensureSessionArtifacts)).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: baseSessionMeta.id,
        prompt: baseRunOptions.prompt,
        answerMarkdown: "ok markdown",
        conversationUrl: "https://chatgpt.com/c/demo",
      }),
    );
    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "completed",
      artifacts: [
        { kind: "transcript", path: "/tmp/transcript.md" },
        { kind: "deep-research-report", path: "/tmp/deep-research-report.md" },
      ],
      response: { status: "completed" },
      browser: expect.objectContaining({
        modelSelection: expect.objectContaining({ resolvedLabel: "Pro", verified: true }),
      }),
    });
    expect(vi.mocked(sendSessionNotification)).toHaveBeenCalled();
    expect(sessionStoreMock.updateSession.mock.calls).toContainEqual([
      baseSessionMeta.id,
      expect.objectContaining({
        status: "running",
        response: { status: "incomplete", incompleteReason: "incomplete-capture" },
      }),
    ]);
    expect(sessionStoreMock.updateSession.mock.invocationCallOrder.at(-1)).toBeGreaterThan(
      vi.mocked(sendSessionNotification).mock.invocationCallOrder.at(-1) ?? 0,
    );
  });

  test("does not repeat completion side effects when auto-reattach persistence fails", async () => {
    const automationError = new BrowserAutomationError("assistant timed out", {
      stage: "assistant-timeout",
      runtime: { chromePort: 9222, chromeHost: "127.0.0.1", tabUrl: "https://chatgpt.com/c/demo" },
    });
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);
    vi.mocked(resumeBrowserSession).mockResolvedValue({
      answerText: "ok text",
      answerMarkdown: "ok markdown",
    });
    sessionStoreMock.updateSession.mockImplementation(
      async (_sessionId: string, updates: Partial<SessionMetadata>) => {
        if (updates.status === "completed") {
          throw new Error("metadata write failed");
        }
        return { ...baseSessionMeta, ...updates };
      },
    );

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: {
          chromePath: null,
          autoReattachDelayMs: 0,
          autoReattachIntervalMs: 1,
          autoReattachTimeoutMs: 1000,
        },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("metadata write failed");

    expect(vi.mocked(resumeBrowserSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendSessionNotification)).toHaveBeenCalledTimes(1);
    expect(fsPromises.appendFile).toHaveBeenCalledTimes(1);
    expect(sessionStoreMock.updateSession.mock.calls.at(-1)?.[1]).toMatchObject({
      status: "error",
      errorMessage: "metadata write failed",
      response: { status: "error", incompleteReason: "incomplete-capture" },
    });
  });

  test("settles a terminal assistant UI error from auto-reattach without retrying", async () => {
    const timeoutError = new BrowserAutomationError("assistant timed out", {
      stage: "assistant-timeout",
      runtime: { chromePort: 9222, chromeHost: "127.0.0.1", tabUrl: "https://chatgpt.com/c/demo" },
    });
    const uiError = new BrowserAutomationError(
      "ChatGPT could not generate the submitted assistant turn and offered Retry.",
      {
        stage: "assistant-ui-error",
        code: "chatgpt-ui-warning",
        uiWarning: {
          type: "temporary_unavailable",
          message: "ChatGPT offered Retry for the submitted assistant turn.",
          source: "assistant-turn",
        },
      },
    );
    vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(timeoutError);
    vi.mocked(resumeBrowserSession).mockRejectedValue(uiError);

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: {
          chromePath: null,
          autoReattachDelayMs: 0,
          autoReattachIntervalMs: 1,
          autoReattachTimeoutMs: 1000,
        },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toBe(uiError);

    expect(vi.mocked(resumeBrowserSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(sendSessionNotification)).not.toHaveBeenCalled();
    const settled = {
      status: "error",
      response: { status: "incomplete", incompleteReason: "incomplete-capture" },
      error: {
        category: "browser-automation",
        message: uiError.message,
        details: uiError.details,
      },
    };
    expect(sessionStoreMock.updateSession.mock.calls.at(-1)?.[1]).toMatchObject({
      ...settled,
      errorMessage: uiError.message,
      browser: expect.objectContaining({
        runtime: expect.objectContaining({ chromePort: 9222 }),
      }),
    });
    expect(sessionStoreMock.updateModelRun.mock.calls.at(-1)?.[2]).toMatchObject(settled);
    expect(log.mock.calls.flat().join("\n")).toContain(
      `oracle session ${baseSessionMeta.id} --render`,
    );
  });

  test.each(["failed turn", "answer"])(
    "keeps the saved retry settings when one-shot recovery ends in a %s",
    async (outcome) => {
      vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(
        new BrowserAutomationError("recoverable disconnect", {
          stage: "connection-lost",
          recoverableDisconnect: true,
          runtime: {
            chromePort: 9222,
            tabUrl: "https://chatgpt.com/c/demo",
            promptSubmitted: true,
          },
        }),
      );
      if (outcome === "answer") {
        vi.mocked(resumeBrowserSession).mockResolvedValueOnce({
          answerText: "recovered",
          answerMarkdown: "recovered",
        });
      } else {
        vi.mocked(resumeBrowserSession).mockRejectedValueOnce(
          new BrowserAutomationError("failed turn", { stage: "assistant-ui-error" }),
        );
      }
      const browserConfig = { chromePath: null, timeoutMs: 30_000, autoReattachIntervalMs: 0 };

      await performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig,
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }).catch(() => undefined);

      const saved = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
      expect(saved?.status).toBe(outcome === "answer" ? "completed" : "error");
      expect(saved?.browser?.config).toEqual(browserConfig);
    },
  );

  test("auto-reattach stops after a hard cap when it cannot capture an answer", async () => {
    vi.useFakeTimers();
    try {
      const automationError = new BrowserAutomationError("assistant timed out", {
        stage: "assistant-timeout",
        runtime: {
          chromePort: 9222,
          chromeHost: "127.0.0.1",
          tabUrl: "https://chatgpt.com/c/demo",
        },
      });
      vi.mocked(runBrowserSessionExecution).mockRejectedValueOnce(automationError);
      vi.mocked(resumeBrowserSession).mockRejectedValue(new Error("not ready"));

      const pending = performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "browser",
        browserConfig: {
          chromePath: null,
          autoReattachDelayMs: 0,
          autoReattachIntervalMs: 60 * 60 * 1000,
          autoReattachTimeoutMs: 1000,
        },
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      });

      await vi.advanceTimersByTimeAsync(2 * 60 * 60 * 1000 + 5_000);
      await pending;

      expect(vi.mocked(resumeBrowserSession).mock.calls.length).toBeGreaterThanOrEqual(2);
      const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
      expect(finalUpdate).toMatchObject({
        status: "error",
        response: { status: "incomplete", incompleteReason: "incomplete-capture" },
      });
      const logLines = log.mock.calls.map((c) => String(c[0])).join("\n");
      expect(logLines).toContain("Auto-reattach stopped");
      expect(logLines).toContain(
        "This run did not return cleanly, but it may still be alive. Reattach:",
      );
      expect(logLines).toContain("oracle session sess-1 --render");
      expect(logLines).toContain("oracle session sess-1 --live");
      expect(logLines).toContain("oracle session sess-1 --harvest");
    } finally {
      vi.useRealTimers();
    }
  });

  test("records response metadata when runOracle throws OracleResponseError", async () => {
    const errorResponse: OracleResponse = { id: "resp-error", output: [], usage: {} };
    const usage = {
      inputTokens: 2,
      outputTokens: 3,
      reasoningTokens: 0,
      totalTokens: 5,
      cost: 0.001,
    };
    vi.mocked(runOracle).mockRejectedValue(new OracleResponseError("boom", errorResponse, usage));

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "api",
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("boom");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      response: expect.objectContaining({ responseId: "resp-error" }),
      usage,
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "running" }),
    );
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "error" }),
    );
  });

  test("captures transport failures when OracleTransportError thrown", async () => {
    vi.mocked(runOracle).mockRejectedValue(new OracleTransportError("client-timeout", "timeout"));

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "api",
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("timeout");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      transport: { reason: "client-timeout" },
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "error" }),
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining("Transport"));
  });

  test("stores api-error transport message for later rendering", async () => {
    vi.mocked(runOracle).mockRejectedValue(new OracleTransportError("api-error", "quota exceeded"));

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "api",
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("quota exceeded");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      transport: { reason: "api-error" },
      errorMessage: "quota exceeded",
    });
  });

  test("captures user errors when OracleUserError thrown", async () => {
    vi.mocked(runOracle).mockRejectedValue(
      new FileValidationError("too large", { path: "foo.txt" }),
    );

    await expect(
      performSessionRun({
        sessionMeta: baseSessionMeta,
        runOptions: baseRunOptions,
        mode: "api",
        cwd: "/tmp",
        log,
        write,
        version: cliVersion,
      }),
    ).rejects.toThrow("too large");

    const finalUpdate = sessionStoreMock.updateSession.mock.calls.at(-1)?.[1];
    expect(finalUpdate).toMatchObject({
      status: "error",
      error: expect.objectContaining({ category: "file-validation", message: "too large" }),
    });
    expect(sessionStoreMock.updateModelRun).toHaveBeenCalledWith(
      baseSessionMeta.id,
      "gpt-5.2-pro",
      expect.objectContaining({ status: "error" }),
    );
    expect(log).toHaveBeenCalledWith(expect.stringContaining("User error (file-validation)"));
  });
});
