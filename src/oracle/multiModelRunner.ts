import fs from "node:fs/promises";
import path from "node:path";
import { sessionStore, type SessionMetadata, type SessionStore } from "../sessionStore.js";
import type { RunOracleOptions, ModelName, UsageSummary } from "../oracle.js";
import {
  runOracle,
  OracleResponseError,
  OracleTransportError,
  extractResponseMetadata,
  asOracleUserError,
  extractTextOutput,
  classifyProviderFailure,
} from "../oracle.js";
import { resolveOverriddenApiModel } from "./modelResolver.js";
import { findOscProgressSequences, OSC_PROGRESS_PREFIX } from "osc-progress";

export interface MultiModelRunParams {
  sessionMeta: SessionMetadata;
  runOptions: RunOracleOptions;
  models: ModelName[];
  cwd: string;
  version: string;
  /** Optional callback invoked as soon as an individual model finishes (before aggregate completion). */
  onModelDone?: (result: ModelExecutionResult) => Promise<void> | void;
}

export interface ModelExecutionResult {
  model: ModelName;
  usage: UsageSummary;
  answerText: string;
  logPath: string;
}

export interface MultiModelRunSummary {
  fulfilled: ModelExecutionResult[];
  rejected: Array<{ model: ModelName; reason: unknown }>;
  elapsedMs: number;
}

type ModelStore = Pick<SessionStore, "createLogWriter" | "updateModelRun" | "getPaths">;

interface MultiModelRunDependencies {
  store?: ModelStore;
  runOracleImpl?: typeof runOracle;
  now?: () => number;
}

function forwardOscProgress(chunk: string, shouldForward: boolean): void {
  if (!shouldForward || !chunk.includes(OSC_PROGRESS_PREFIX)) {
    return;
  }
  for (const seq of findOscProgressSequences(chunk)) {
    process.stdout.write(seq.raw);
  }
}

export async function runMultiModelApiSession(
  { sessionMeta, runOptions, models, cwd, onModelDone }: MultiModelRunParams,
  {
    store = sessionStore,
    runOracleImpl = runOracle,
    now = Date.now,
  }: MultiModelRunDependencies = {},
): Promise<MultiModelRunSummary> {
  const startMark = now();

  const executions = models.map((model) =>
    startModelExecution({
      sessionMeta,
      runOptions,
      model,
      cwd,
      store,
      runOracleImpl,
    }),
  );
  const settled = await Promise.allSettled(
    executions.map(({ promise }) =>
      promise.then(async (value) => {
        if (onModelDone) await onModelDone(value);
        return value;
      }),
    ),
  );
  const fulfilled: ModelExecutionResult[] = [];
  const rejected: Array<{ model: ModelName; reason: unknown }> = [];
  settled.forEach((result, index) => {
    const exec = executions[index];
    if (result.status === "fulfilled") {
      fulfilled.push(result.value);
    } else {
      rejected.push({ model: exec.model, reason: result.reason });
    }
  });

  return {
    fulfilled,
    rejected,
    elapsedMs: now() - startMark,
  };
}

function startModelExecution({
  sessionMeta,
  runOptions,
  model,
  cwd,
  store,
  runOracleImpl,
}: {
  sessionMeta: SessionMetadata;
  runOptions: RunOracleOptions;
  model: ModelName;
  cwd: string;
  store: ModelStore;
  runOracleImpl: typeof runOracle;
}): { model: ModelName; promise: Promise<ModelExecutionResult> } {
  const logWriter = store.createLogWriter(sessionMeta.id, model);
  const perModelOptions: RunOracleOptions = {
    ...runOptions,
    model,
    models: undefined,
    sessionId: `${sessionMeta.id}:${model}`,
  };
  const mirrorOscProgress = process.stdout.isTTY === true;
  const perModelWrite = (chunk: string): boolean => {
    logWriter.writeChunk(chunk);
    forwardOscProgress(chunk, mirrorOscProgress);
    return true;
  };

  const promise = (async () => {
    await store.updateModelRun(sessionMeta.id, model, {
      status: "running",
      queuedAt: new Date().toISOString(),
      startedAt: new Date().toISOString(),
    });
    const result = await runOracleImpl(
      {
        ...perModelOptions,
        effectiveModelId: resolveOverriddenApiModel(model, runOptions.modelOverrides) ?? model,
        // Drop per-model preamble; the aggregate runner prints the shared header and tips once.
        suppressHeader: true,
        suppressAnswerHeader: true,
        suppressTips: true,
      },
      {
        cwd,
        log: logWriter.logLine,
        write: perModelWrite,
      },
    );
    if (result.mode !== "live") {
      throw new Error("Unexpected preview result while running a session.");
    }
    const answerText = extractTextOutput(result.response);
    await store.updateModelRun(sessionMeta.id, model, {
      status: "completed",
      completedAt: new Date().toISOString(),
      usage: result.usage,
      response: extractResponseMetadata(result.response),
      transport: undefined,
      error: undefined,
      log: await describeLog(sessionMeta.id, logWriter.logPath, store),
    });
    return {
      model,
      usage: result.usage,
      answerText,
      logPath: logWriter.logPath,
    };
  })()
    .catch(async (error) => {
      const userError = asOracleUserError(error);
      const providerFailure = classifyProviderFailure(error, {
        model,
        providerMode: runOptions.provider,
        azure: runOptions.azure,
        baseUrl: runOptions.baseUrl,
        apiKey: runOptions.apiKey,
      });
      const responseMetadata = error instanceof OracleResponseError ? error.metadata : undefined;
      const transportMetadata =
        error instanceof OracleTransportError ? { reason: error.reason } : undefined;
      await store.updateModelRun(sessionMeta.id, model, {
        status: "error",
        completedAt: new Date().toISOString(),
        ...(error instanceof OracleResponseError && error.usage && { usage: error.usage }),
        response: responseMetadata,
        transport: transportMetadata,
        error: userError
          ? {
              category: userError.category,
              message: userError.message,
              details: userError.details,
            }
          : providerFailure
            ? {
                category: providerFailure.category,
                message: providerFailure.label,
                details: {
                  provider: providerFailure.provider,
                  keyEnv: providerFailure.keyEnv,
                  providerMessage: providerFailure.providerMessage,
                  fix: providerFailure.fix,
                },
              }
            : undefined,
        log: await describeLog(sessionMeta.id, logWriter.logPath, store),
      });
      throw error;
    })
    .finally(() => {
      logWriter.stream.end();
    });

  return { model, promise };
}

async function describeLog(
  sessionId: string,
  logFilePath: string,
  store: ModelStore,
): Promise<{ path: string; bytes?: number }> {
  const { dir } = await store.getPaths(sessionId);
  const relative = path.relative(dir, logFilePath);
  try {
    const stats = await fs.stat(logFilePath);
    return { path: relative, bytes: stats.size };
  } catch {
    return { path: relative };
  }
}
