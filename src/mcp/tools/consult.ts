import type { McpServer, CallToolResult, ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { getCliVersion } from "../../version.js";
import { ensureBrowserAvailable, mapConsultToRunOptions } from "../utils.js";
import type { RunOracleOptions } from "../../oracle.js";
import type { EngineMode } from "../../cli/engine.js";
import type {
  BrowserSessionConfig,
  SessionArtifact,
  SessionModelRun,
  SessionMetadata,
} from "../../sessionStore.js";
import { sessionStore } from "../../sessionStore.js";
import { resolveRemoteServiceConfig } from "../../remote/remoteServiceConfig.js";
import { createRemoteBrowserExecutor } from "../../remote/client.js";
import type { BrowserSessionRunnerDeps } from "../../browser/sessionRunner.js";
import { performSessionRun } from "../../cli/sessionRunner.js";
import { runDryRunSummary } from "../../cli/dryRun.js";
import { CHATGPT_URL } from "../../browser/constants.js";
import { resolveBrowserNoFocus } from "../../browser/config.js";
import {
  applyConsultPreset,
  consultInputSchema,
  consultInputShape,
  textContent,
  toolError,
  type ConsultInput,
} from "../types.js";
import { loadUserConfig, type UserConfig } from "../../config.js";
import { resolveNotificationSettings } from "../../cli/notifier.js";
import {
  assertBrowserThinkingTarget,
  isGpt6ProAlias,
  mapModelToBrowserLabel,
  resolveBrowserModelLabel,
  resolveDefaultBrowserThinkingTime,
} from "../../cli/browserConfig.js";
import { normalizeThinkingTimeLevel } from "../../oracle/thinkingTime.js";
import { launchDetachedSession } from "../../cli/detachedSession.js";
import { buildSessionLifecycle } from "../../cli/sessionLifecycle.js";

export async function readSessionLogTail(sessionId: string): Promise<string> {
  try {
    return (await sessionStore.readLog(sessionId)).slice(-4_000);
  } catch {
    return "";
  }
}

export const consultModelSummaryShape = z.object({
  model: z.string(),
  status: z.string(),
  startedAt: z.string().optional(),
  completedAt: z.string().optional(),
  usage: z
    .object({
      inputTokens: z.number().optional(),
      outputTokens: z.number().optional(),
      reasoningTokens: z.number().optional(),
      totalTokens: z.number().optional(),
      cost: z.number().optional(),
    })
    .optional(),
  response: z
    .object({
      id: z.string().optional(),
      requestId: z.string().optional(),
      status: z.string().optional(),
    })
    .optional(),
  error: z
    .object({
      category: z.string().optional(),
      message: z.string().optional(),
    })
    .optional(),
  logPath: z.string().optional(),
});

export const consultArtifactSummaryShape = z.object({
  kind: z.enum(["transcript", "deep-research-report", "image", "file"]),
  path: z.string(),
  label: z.string().optional(),
  mimeType: z.string().optional(),
  sizeBytes: z.number().optional(),
});

export const consultImageSummaryShape = consultArtifactSummaryShape.extend({
  kind: z.literal("image"),
  alt: z.string().optional(),
  width: z.number().optional(),
  height: z.number().optional(),
  fileId: z.string().optional(),
});

const consultDryRunResolvedShape = z.object({
  resolvedEngine: z.enum(["api", "browser"]),
  model: z.string(),
  models: z.array(z.string()).optional(),
  files: z.array(z.string()),
  followUpCount: z.number(),
  browser: z
    .object({
      desiredModel: z.string().nullable().optional(),
      thinkingTime: z.string().nullable().optional(),
      modelStrategy: z.string().nullable().optional(),
      researchMode: z.string().nullable().optional(),
      attachments: z.string().optional(),
      bundleFiles: z.boolean().optional(),
      bundleFormat: z.enum(["auto", "text", "zip"]).optional(),
      keepBrowser: z.boolean().optional(),
      manualLogin: z.boolean().optional(),
      profileDir: z.string().nullable().optional(),
      chatgptUrl: z.string().nullable().optional(),
      imageOutputPath: z.string().nullable().optional(),
    })
    .optional(),
  guidance: z.array(z.string()),
});

export const consultOutputShape = {
  sessionId: z.string().optional(),
  status: z.string(),
  output: z.string(),
  dryRun: z.boolean().optional(),
  resolved: consultDryRunResolvedShape.optional(),
  models: z.array(consultModelSummaryShape).optional(),
  artifacts: z.array(consultArtifactSummaryShape).optional(),
  images: z.array(consultImageSummaryShape).optional(),
  detached: z.boolean().optional(),
} satisfies z.ZodRawShape;

export type ConsultModelSummary = z.infer<typeof consultModelSummaryShape>;
export type ConsultArtifactSummary = z.infer<typeof consultArtifactSummaryShape>;
export type ConsultImageSummary = z.infer<typeof consultImageSummaryShape>;
export type ConsultDryRunResolved = z.infer<typeof consultDryRunResolvedShape>;

export function summarizeModelRunsForConsult(
  runs?: SessionModelRun[] | null,
): ConsultModelSummary[] | undefined {
  if (!runs || runs.length === 0) {
    return undefined;
  }
  return runs.map((run) => {
    const { response, error } = run;
    return {
      model: run.model,
      status: run.status ?? "unknown",
      startedAt: run.startedAt,
      completedAt: run.completedAt,
      usage: run.usage,
      response: response
        ? {
            id: response.id ?? undefined,
            requestId: response.requestId ?? undefined,
            status: response.status ?? undefined,
          }
        : undefined,
      error: error ? { category: error.category, message: error.message } : undefined,
      logPath: run.log?.path,
    };
  });
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function summarizeArtifactsForConsult(
  artifacts?: SessionArtifact[] | null,
): ConsultArtifactSummary[] | undefined {
  if (!artifacts || artifacts.length === 0) {
    return undefined;
  }
  return artifacts.map(summarizeArtifact);
}

function summarizeArtifact(artifact: SessionArtifact): ConsultArtifactSummary {
  return {
    kind: artifact.kind,
    path: artifact.path,
    label: artifact.label,
    mimeType: artifact.mimeType,
    sizeBytes: artifact.sizeBytes,
  };
}

export function summarizeImageArtifactsForConsult(
  artifacts?: SessionArtifact[] | null,
): ConsultImageSummary[] | undefined {
  const images = (artifacts ?? [])
    .filter((artifact) => artifact.kind === "image")
    .map((artifact) => {
      const image = artifact as SessionArtifact & Record<string, unknown>;
      return {
        ...summarizeArtifact(artifact),
        kind: "image" as const,
        alt: optionalString(image.alt),
        width: optionalNumber(image.width),
        height: optionalNumber(image.height),
        fileId: optionalString(image.fileId),
      };
    });
  return images.length > 0 ? images : undefined;
}

export function summarizeSession(metadata: SessionMetadata) {
  return {
    models: summarizeModelRunsForConsult(metadata.models),
    artifacts: summarizeArtifactsForConsult(metadata.artifacts),
    images: summarizeImageArtifactsForConsult(metadata.artifacts),
  };
}

export function buildConsultBrowserConfig({
  userConfig,
  env,
  runModel,
  inputModel,
  browserModelLabel,
  browserThinkingTime,
  browserModelStrategy,
  browserResearchMode,
  browserArchive,
  browserKeepBrowser,
}: {
  userConfig: UserConfig;
  env: Record<string, string | undefined>;
  runModel: string;
  inputModel?: string;
} & Pick<
  ConsultInput,
  | "browserModelLabel"
  | "browserThinkingTime"
  | "browserModelStrategy"
  | "browserResearchMode"
  | "browserArchive"
  | "browserKeepBrowser"
>): BrowserSessionConfig {
  const configuredBrowser = userConfig.browser ?? {};
  const envProfileDir = (env.ORACLE_BROWSER_PROFILE_DIR ?? "").trim();
  const hasProfileDir = envProfileDir.length > 0;
  const preferredLabel = (browserModelLabel ?? inputModel)?.trim();
  const isChatGptModel = runModel.startsWith("gpt-") && !runModel.includes("codex");
  const desiredModel = isChatGptModel
    ? mapModelToBrowserLabel(runModel)
    : resolveBrowserModelLabel(preferredLabel, runModel);
  const configuredUrl = configuredBrowser.chatgptUrl ?? configuredBrowser.url ?? CHATGPT_URL;
  const manualLogin = hasProfileDir
    ? true
    : (configuredBrowser.manualLogin ?? process.platform === "win32");
  const configuredThinkingTime = normalizeThinkingTimeLevel(configuredBrowser.thinkingTime);
  const modelStrategy = browserModelStrategy ?? configuredBrowser.modelStrategy;
  const defaultThinkingTime = resolveDefaultBrowserThinkingTime({
    model: runModel,
    requestedModel: inputModel,
    modelStrategy,
  });
  const thinkingTime =
    browserThinkingTime ??
    (isGpt6ProAlias(inputModel) ? defaultThinkingTime : undefined) ??
    configuredThinkingTime ??
    defaultThinkingTime;
  assertBrowserThinkingTarget(desiredModel, thinkingTime, modelStrategy);

  return {
    ...configuredBrowser,
    url: configuredUrl,
    chatgptUrl: configuredUrl,
    cookieSync: manualLogin
      ? configuredBrowser.manualLoginCookieSync === true
      : configuredBrowser.cookieSync === true,
    headless: configuredBrowser.headless ?? false,
    hideWindow: configuredBrowser.hideWindow ?? false,
    // Record the setting the run uses, as the CLI does, so recovery follows this run.
    noFocus: resolveBrowserNoFocus(configuredBrowser),
    keepBrowser: browserKeepBrowser ?? configuredBrowser.keepBrowser ?? false,
    manualLogin,
    manualLoginProfileDir: manualLogin
      ? ((envProfileDir || configuredBrowser.manualLoginProfileDir) ?? null)
      : null,
    thinkingTime,
    modelStrategy,
    researchMode: browserResearchMode ?? configuredBrowser.researchMode,
    archiveConversations: browserArchive ?? configuredBrowser.archiveConversations,
    desiredModel,
    modelIsImplicitDefault: !inputModel && !userConfig.model && !browserModelLabel,
  };
}

export function buildConsultDryRunResolved({
  resolvedEngine,
  runOptions,
  browserConfig,
}: {
  resolvedEngine: "api" | "browser";
  runOptions: RunOracleOptions;
  browserConfig?: BrowserSessionConfig;
}): ConsultDryRunResolved {
  const guidance: string[] = [];
  const followUpCount = runOptions.browserFollowUps?.filter((entry) => entry.trim()).length ?? 0;
  if (resolvedEngine === "api") {
    guidance.push(
      'API engine requires provider credentials. If the operator has ChatGPT Pro but no API key, retry with engine:"browser" or preset:"chatgpt-pro-heavy".',
    );
  }
  if (resolvedEngine === "browser") {
    guidance.push(
      "Browser engine uses the signed-in ChatGPT profile; run dryRun:true before live use.",
    );
    if (browserConfig?.manualLogin) {
      const profile = browserConfig.manualLoginProfileDir ?? "~/.oracle/browser-profile";
      guidance.push(
        `Manual-login browser mode uses Oracle's private Chrome profile at ${profile}, separate from your normal Chrome profile.`,
      );
      guidance.push(
        `First-time setup: run oracle --engine browser --browser-manual-login --browser-keep-browser --browser-manual-login-profile-dir ${JSON.stringify(profile)} -p "HI", sign into ChatGPT in that window, then retry the consult.`,
      );
      guidance.push(
        "If this profile is not signed in, non-setup MCP/browser runs fail fast instead of waiting for the full browser timeout.",
      );
    }
  }
  const desiredModel = browserConfig?.desiredModel ?? null;
  const thinkingTime = browserConfig?.thinkingTime ?? null;
  if (runOptions.model === "gpt-5.5-pro" && thinkingTime === "heavy") {
    guidance.push(
      'gpt-5.5-pro should normally use Pro Extended. Use model:"gpt-5.5" with browserThinkingTime:"heavy" only when you explicitly want Thinking Heavy.',
    );
  }
  const chatgptUrl = browserConfig?.chatgptUrl ?? browserConfig?.url ?? null;
  if (chatgptUrl?.includes("/project")) {
    guidance.push(
      "This ChatGPT project URL is persistent. Project Sources should be mutated only by the project_sources tool with confirmMutation:true.",
    );
  }
  if (followUpCount > 0) {
    guidance.push(
      "This is a multi-turn browser consult; all follow-ups stay in one ChatGPT conversation.",
    );
  }
  const imageOutputPath = runOptions.generateImage ?? runOptions.outputPath ?? null;
  if (resolvedEngine === "browser" && imageOutputPath) {
    guidance.push(
      "ChatGPT generated images will use the image-aware wait/download path and return saved files in structuredContent.images.",
    );
  }
  return {
    resolvedEngine,
    model: runOptions.model,
    models: runOptions.models,
    files: runOptions.file ?? [],
    followUpCount,
    browser:
      resolvedEngine === "browser"
        ? {
            desiredModel,
            thinkingTime,
            modelStrategy: browserConfig?.modelStrategy ?? null,
            researchMode: browserConfig?.researchMode ?? null,
            attachments: runOptions.browserAttachments,
            bundleFiles: runOptions.browserBundleFiles,
            bundleFormat: runOptions.browserBundleFormat,
            keepBrowser: browserConfig?.keepBrowser,
            manualLogin: browserConfig?.manualLogin,
            profileDir: browserConfig?.manualLoginProfileDir ?? null,
            chatgptUrl,
            imageOutputPath,
          }
        : undefined,
    guidance,
  };
}

export function formatConsultDryRunResolved(details: ConsultDryRunResolved): string[] {
  const lines = [
    "[dry-run] MCP resolved request:",
    `  engine: ${details.resolvedEngine}`,
    `  model: ${details.model}`,
  ];
  if (details.models && details.models.length > 0) {
    lines.push(`  models: ${details.models.join(", ")}`);
  }
  lines.push(`  files: ${details.files.length}`);
  if (details.browser) {
    lines.push(`  browser desired model: ${details.browser.desiredModel ?? "(default)"}`);
    lines.push(`  browser thinking time: ${details.browser.thinkingTime ?? "(default)"}`);
    lines.push(`  browser model strategy: ${details.browser.modelStrategy ?? "(default)"}`);
    lines.push(`  browser research mode: ${details.browser.researchMode ?? "off"}`);
    lines.push(`  browser attachments: ${details.browser.attachments ?? "auto"}`);
    lines.push(`  browser bundle files: ${details.browser.bundleFiles ? "yes" : "no"}`);
    lines.push(`  browser bundle format: ${details.browser.bundleFormat ?? "auto"}`);
    lines.push(`  browser keep browser: ${details.browser.keepBrowser ? "yes" : "no"}`);
    lines.push(`  browser manual login: ${details.browser.manualLogin ? "yes" : "no"}`);
    if (details.browser.profileDir) {
      lines.push(`  browser profile: ${details.browser.profileDir}`);
    }
    if (details.browser.chatgptUrl) {
      lines.push(`  ChatGPT URL: ${details.browser.chatgptUrl}`);
    }
    if (details.browser.imageOutputPath) {
      lines.push(`  image output: ${details.browser.imageOutputPath}`);
    }
  }
  lines.push(`  follow-ups: ${details.followUpCount}`);
  for (const guidance of details.guidance) {
    lines.push(`  guidance: ${guidance}`);
  }
  return lines;
}

export async function runConsultTool(
  input: unknown,
  {
    log: requestLog,
    launchDetached = launchDetachedSession,
  }: {
    log: ServerContext["mcpReq"]["log"];
    launchDetached?: typeof launchDetachedSession;
  },
): Promise<CallToolResult> {
  let parsedInput;
  try {
    parsedInput = applyConsultPreset(consultInputSchema.parse(input));
  } catch (error) {
    return toolError(error);
  }
  const { model, waitForCompletion = true, dryRun, slug } = parsedInput;
  const { config: userConfig } = await loadUserConfig();
  let runOptions: RunOracleOptions;
  let resolvedEngine: EngineMode;
  try {
    ({ runOptions, resolvedEngine } = mapConsultToRunOptions({ ...parsedInput, userConfig }));
  } catch (error) {
    return toolError(error);
  }
  const cwd = process.cwd();
  // A disconnected log subscriber must not interrupt the durable worker.
  const sendLog = (text: string, level: "info" | "debug" = "info") =>
    requestLog(level, { text, bytes: Buffer.byteLength(text, "utf8") }).catch(() => undefined);

  const resolvedRemote = resolveRemoteServiceConfig({ userConfig, env: process.env });
  let browserConfig: BrowserSessionConfig | undefined;
  if (resolvedEngine === "browser") {
    browserConfig = buildConsultBrowserConfig({
      ...parsedInput,
      userConfig,
      env: process.env,
      runModel: runOptions.model,
      inputModel: model,
    });
  }

  if (dryRun) {
    const lines: string[] = [];
    const log = (line: string): void => {
      lines.push(line);
      sendLog(line);
    };
    const resolved = buildConsultDryRunResolved({
      resolvedEngine,
      runOptions,
      browserConfig,
    });
    await runDryRunSummary({
      engine: resolvedEngine,
      runOptions,
      cwd,
      version: getCliVersion(),
      log,
      browserConfig,
    });
    for (const line of formatConsultDryRunResolved(resolved)) {
      log(line);
    }
    const output = lines.join("\n").trim();
    return {
      content: textContent(output),
      structuredContent: {
        status: "dry-run",
        output,
        dryRun: true,
        resolved,
      },
    };
  }

  if (!waitForCompletion && resolvedEngine === "browser" && resolvedRemote.host) {
    return toolError(
      "Detached MCP consults are not supported with a remote browser service yet. Keep waitForCompletion:true for this run.",
    );
  }
  if (!waitForCompletion && process.env.ORACLE_NO_DETACH === "1") {
    return toolError(
      "Detached MCP consults are disabled by ORACLE_NO_DETACH=1. Remove it or keep waitForCompletion:true.",
    );
  }

  const browserGuard = ensureBrowserAvailable(resolvedEngine, {
    remoteHost: resolvedRemote.host,
  });
  if (browserGuard) {
    return toolError(browserGuard);
  }

  let browserDeps: BrowserSessionRunnerDeps | undefined;
  if (resolvedEngine === "browser" && resolvedRemote.host) {
    if (!resolvedRemote.token) {
      return toolError(
        `Remote host configured (${resolvedRemote.host}) but remote token is missing. Run \`oracle bridge client --connect <...>\` or set ORACLE_REMOTE_TOKEN.`,
      );
    }
    browserDeps = {
      executeBrowser: createRemoteBrowserExecutor({
        host: resolvedRemote.host,
        token: resolvedRemote.token,
      }),
    };
  }

  const notifications = resolveNotificationSettings({
    env: process.env,
    config: userConfig.notify,
  });

  const sessionMeta = await sessionStore.createSession(
    {
      ...runOptions,
      mode: resolvedEngine,
      slug,
      browserConfig,
      waitPreference: waitForCompletion,
    },
    cwd,
    notifications,
  );

  if (!waitForCompletion) {
    try {
      await launchDetached({
        sessionId: sessionMeta.id,
        prepare: async (workerPid) => {
          const lifecycle = buildSessionLifecycle({
            engine: resolvedEngine,
            detached: true,
            workerPid,
            reattachCommand: `oracle session ${sessionMeta.id}`,
          });
          await sessionStore.updateSession(sessionMeta.id, {
            status: "running",
            startedAt: new Date().toISOString(),
            lifecycle,
          });
        },
      });
      const started = (await sessionStore.readSession(sessionMeta.id)) ?? sessionMeta;
      const summary = `Session ${sessionMeta.id} (${started.status}; detached)`;
      return {
        content: textContent(
          `${summary}\nUse the wait tool with id=${JSON.stringify(sessionMeta.id)} to wait without polling.`,
        ),
        structuredContent: {
          sessionId: sessionMeta.id,
          status: started.status,
          output: "",
          ...summarizeSession(started),
          detached: true,
        },
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await sessionStore
        .updateSession(sessionMeta.id, {
          status: "error",
          completedAt: new Date().toISOString(),
          errorMessage: message,
          response: { status: "error" },
          error: { category: "internal", message },
        })
        .catch(() => undefined);
      return toolError(`Unable to start detached session ${sessionMeta.id}: ${message}`);
    }
  }

  const logWriter = sessionStore.createLogWriter(sessionMeta.id);
  // Stream logs to both the session log and MCP logging notifications, but avoid buffering in memory
  const log = (line?: string): void => {
    logWriter.logLine(line);
    if (line !== undefined) {
      sendLog(line);
    }
  };
  const write = (chunk: string): boolean => {
    logWriter.writeChunk(chunk);
    sendLog(chunk, "debug");
    return true;
  };

  try {
    await performSessionRun({
      sessionMeta,
      runOptions,
      mode: resolvedEngine,
      browserConfig,
      cwd,
      log,
      write,
      version: getCliVersion(),
      notifications,
      muteStdout: true,
      browserDeps,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    log(`Run failed: ${message}`);
    return toolError(`Session ${sessionMeta.id} failed: ${message}`);
  } finally {
    logWriter.stream.end();
  }

  try {
    const finalMeta = (await sessionStore.readSession(sessionMeta.id)) ?? sessionMeta;
    const summary = `Session ${sessionMeta.id} (${finalMeta.status})`;
    const logTail = await readSessionLogTail(sessionMeta.id);
    return {
      content: textContent([summary, logTail || "(log empty)"].join("\n").trim()),
      structuredContent: {
        sessionId: sessionMeta.id,
        status: finalMeta.status,
        output: logTail,
        ...summarizeSession(finalMeta),
      },
    };
  } catch (error) {
    return toolError(
      `Session completed but metadata fetch failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

export function registerConsultTool(server: McpServer): void {
  server.registerTool(
    "consult",
    {
      title: "Run an oracle session",
      description:
        'Run an Oracle session (API or ChatGPT browser automation). Use `files` to attach project context. If `engine` is omitted, Oracle follows CLI defaults: config/ORACLE_ENGINE first, then API when OPENAI_API_KEY is set, otherwise browser. Browser GPT-5.5 Pro consults can take many minutes; set `waitForCompletion:false` to return a durable sessionId immediately, then use `wait` to block without agent-side polling. Use `dryRun:true` first when configuring an agent and inspect `sessions`/`oracle status` before retrying. Browser manual-login uses a private Oracle Chrome profile separate from the user\'s normal Chrome; dry-run output includes first-time setup guidance when that path is active. For browser-based image/file uploads, set `browserAttachments:"always"`. For ChatGPT image generation, set `generateImage` to enable the same image wait/download path as CLI --generate-image and read returned paths from `images`. Browser consults can include `browserFollowUps` for a multi-turn ChatGPT review in one conversation. Sessions are stored under `ORACLE_HOME_DIR` (shared with the CLI).',
      inputSchema: z.object(consultInputShape),
      outputSchema: z.object(consultOutputShape),
    },
    async (input: unknown, context) => runConsultTool(input, { log: context.mcpReq.log }),
  );
}
