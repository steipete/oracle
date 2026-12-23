import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { finished } from "node:stream/promises";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import {
  OracleResponseError,
  type RunOracleOptions,
  type RunOracleResult,
} from "../../src/oracle.js";
import {
  runMultiModelApiSession,
  type MultiModelRunParams,
} from "../../src/oracle/multiModelRunner.js";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";
import { sessionStore } from "../../src/sessionStore.js";

function successResult(model: string): RunOracleResult {
  return {
    mode: "live",
    usage: { inputTokens: 10, outputTokens: 5, reasoningTokens: 0, totalTokens: 15 },
    elapsedMs: 42,
    response: {
      id: `resp-${model}`,
      status: "completed",
      usage: {},
      output: [{ type: "text", text: `answer-${model}` }],
      _request_id: `req-${model}`,
    },
  };
}

describe("runMultiModelApiSession", () => {
  let home: string;
  const logs: Promise<void>[] = [];

  beforeEach(async () => {
    home = await mkdtemp(path.join(os.tmpdir(), "oracle-multi-"));
    setOracleHomeDirOverrideForTest(home);
    const createWriter = sessionStore.createLogWriter;
    vi.spyOn(sessionStore, "createLogWriter").mockImplementation((id, model) => {
      const writer = createWriter(id, model);
      logs.push(finished(writer.stream));
      return writer;
    });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    setOracleHomeDirOverrideForTest(null);
    await Promise.all(logs.splice(0));
    await rm(home, { recursive: true, force: true });
  });

  async function panel(models: string[]): Promise<MultiModelRunParams> {
    const runOptions = {
      prompt: "Cross-check this design",
      model: models[0],
      models,
      search: false,
    };
    const sessionMeta = await sessionStore.createSession(runOptions, home);
    return { sessionMeta, runOptions, models, cwd: home, version: "test" };
  }

  test("stores billed usage for a model that hits the output limit", async () => {
    const params = await panel(["claude-opus-5-6", "claude-sonnet-5-5"]);
    const usage = {
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      reasoningTokens: 0,
      cost: 0.00014,
    };
    await runMultiModelApiSession(params, {
      runOracleImpl: async ({ model }) => {
        if (model === "claude-opus-5-6")
          throw new OracleResponseError("limit", { status: "incomplete" }, usage);
        return successResult(model);
      },
    });
    const saved = await sessionStore.readSession(params.sessionMeta.id);
    expect(saved?.models?.find((entry) => entry.model === "claude-opus-5-6")).toMatchObject({
      status: "error",
      usage,
      response: { status: "incomplete" },
    });
  });

  test("records partial success and the provider failure for an unavailable model", async () => {
    const params = await panel(["gpt-5.2-pro", "gpt-5.1", "gemini-3-pro"]);
    const update = vi.spyOn(sessionStore, "updateModelRun");
    const runOracleImpl = vi.fn(async ({ model }: RunOracleOptions) => {
      if (model === "gpt-5.2-pro")
        throw new OracleResponseError("The requested model does not exist.");
      return successResult(model);
    });

    const summary = await runMultiModelApiSession(params, { runOracleImpl });
    expect(summary.fulfilled.map((r) => r.model)).toEqual(["gpt-5.1", "gemini-3-pro"]);
    expect(summary.rejected).toEqual([
      { model: "gpt-5.2-pro", reason: expect.any(OracleResponseError) },
    ]);
    expect(runOracleImpl).toHaveBeenCalledTimes(params.models.length);
    for (const [options] of runOracleImpl.mock.calls) {
      expect(options).toMatchObject({
        suppressHeader: true,
        suppressAnswerHeader: true,
        suppressTips: true,
      });
    }
    for (const model of params.models) {
      const updates = update.mock.calls
        .filter(([, name]) => name === model)
        .map(([, , value]) => value);
      expect(updates.map((u) => u.status)).toEqual([
        "running",
        model === "gpt-5.2-pro" ? "error" : "completed",
      ]);
    }
    const saved = await sessionStore.readSession(params.sessionMeta.id);
    expect(saved?.models?.find((run) => run.model === "gpt-5.2-pro")?.error).toMatchObject({
      category: "model-unavailable",
      message: "model unavailable",
      details: { provider: "openai", keyEnv: "OPENAI_API_KEY" },
    });
  });

  test("keeps Grok and OpenAI output in separate session logs", async () => {
    const params = await panel(["grok-4.1", "gpt-5.1"]);
    const summary = await runMultiModelApiSession(params, {
      runOracleImpl: async ({ model }, deps) => {
        deps?.log?.(`line from ${model}`);
        deps?.write?.(`chunk from ${model}`);
        return successResult(model);
      },
    });
    await Promise.all(logs);
    expect(summary.fulfilled.map((result) => result.model)).toEqual(params.models);
    for (const { model, logPath } of summary.fulfilled) {
      expect(await readFile(logPath, "utf8")).toBe(`line from ${model}\nchunk from ${model}`);
    }
  });

  test("reports completions immediately but returns results in request order", async () => {
    const params = await panel(["gpt-5.1", "gemini-3-pro"]);
    let releaseFirst: () => void;
    const secondDone = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });
    const order: string[] = [];
    const summary = await runMultiModelApiSession(
      {
        ...params,
        onModelDone: ({ model }) => {
          order.push(model);
          if (model === "gemini-3-pro") releaseFirst();
        },
      },
      {
        runOracleImpl: async ({ model }) => {
          if (model === "gpt-5.1") await secondDone;
          return successResult(model);
        },
      },
    );
    expect(order).toEqual(["gemini-3-pro", "gpt-5.1"]);
    expect(summary.fulfilled.map((result) => result.model)).toEqual(params.models);
  });

  test.each([true, false])(
    "logs OSC progress and mirrors only to a terminal (isTTY=%s)",
    async (isTTY) => {
      const params = await panel(["gpt-5.2-pro"]);
      const osc = "\u001b]9;4;3;;Waiting for API\u001b\\";
      const original = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
      const write = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      Object.defineProperty(process.stdout, "isTTY", { configurable: true, value: isTTY });
      try {
        const summary = await runMultiModelApiSession(params, {
          runOracleImpl: async ({ model }, deps) => {
            deps?.write?.(osc);
            return successResult(model);
          },
        });
        await Promise.all(logs);
        expect(write.mock.calls.some(([chunk]) => chunk === osc)).toBe(isTTY);
        expect(await readFile(summary.fulfilled[0].logPath, "utf8")).toBe(osc);
      } finally {
        if (original) Object.defineProperty(process.stdout, "isTTY", original);
        else Reflect.deleteProperty(process.stdout, "isTTY");
      }
    },
  );
});
