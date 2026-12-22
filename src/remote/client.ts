import http from "node:http";
import { createWriteStream } from "node:fs";
import { Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { mkdir, readFile, rename, rm, stat } from "node:fs/promises";
import type { BrowserRunOptions, BrowserRunResult } from "../browserMode.js";
import type { BrowserAttachment, SavedBrowserFile, SavedBrowserImage } from "../browser/types.js";
import {
  appendArtifacts,
  computeFileSha256,
  resolveSessionArtifactsDir,
  resolveUniqueArtifactPath,
  sanitizeArtifactFilename,
  sanitizeArtifactMimeType,
  validateArtifactFile,
} from "../browser/artifacts.js";
import {
  MAX_REMOTE_ARTIFACT_BYTES,
  pickRemoteImageMetadata,
  type RemoteArtifactDescriptor,
  type RemoteRunPayload,
  type RemoteRunEvent,
  type RemoteAttachmentPayload,
} from "./types.js";
import { materializeStagedFallbackBundle } from "../browser/prompt.js";
import { checkRemoteHealth } from "./health.js";
import { parseHostPort } from "../bridge/connection.js";
import { BrowserRunCancelledError } from "../oracle/errors.js";
import { resolveSiblingImagePath } from "../browser/chatgptImages.js";
import { resolveBrowserProvider, resolveRemoteBrowserModel } from "../browser/provider.js";
import type { BrowserExecutorOptions } from "../browser/executor.js";

interface RemoteExecutorOptions {
  host: string;
  token?: string;
  runOptions?: BrowserExecutorOptions;
}

type TransferredBrowserArtifact = SavedBrowserFile | SavedBrowserImage;

export function createRemoteBrowserExecutor({ host, token, runOptions }: RemoteExecutorOptions) {
  return async function remoteBrowserExecutor(
    options: BrowserRunOptions,
  ): Promise<BrowserRunResult> {
    const model = resolveRemoteBrowserModel(
      options.model ?? runOptions?.model,
      options.config?.desiredModel,
    );
    const gemini = resolveBrowserProvider(model) === "gemini";
    if (
      gemini &&
      (runOptions?.editImage ||
        runOptions?.generateImage ||
        options.generateImagePath ||
        options.outputPath)
    ) {
      throw new Error(
        "Remote Gemini image generation and editing are not supported; run these requests locally.",
      );
    }
    if (options.config?.researchMode === "search") {
      throw new Error(
        "Web Search is a local browser pilot; --remote-host does not negotiate this capability yet. Use local Chrome or --browser-attach-running.",
      );
    }
    const callerSignal = options.signal;
    const imageOutputRequested = Boolean(options.generateImagePath || options.outputPath);
    if (callerSignal?.aborted)
      throw new BrowserRunCancelledError("Browser run cancelled before the request was sent.");
    if (callerSignal || imageOutputRequested) {
      const health = await checkRemoteHealth({ host, token, signal: callerSignal });
      if (callerSignal?.aborted) throw new BrowserRunCancelledError();
      if (
        imageOutputRequested &&
        (!health.ok ||
          health.capabilities?.generatedImages !== true ||
          health.capabilities.artifactProtocolVersion !== 1)
      ) {
        throw new Error(
          "Remote host cannot capture and transfer generated images; upgrade Oracle on the host and retry. The image request was not sent.",
        );
      }
      if (callerSignal && health.capabilities?.runCancellation !== true)
        throw new Error(
          "Remote host does not support run cancellation; upgrade the host before using an AbortSignal.",
        );
    }
    const payload: RemoteRunPayload = {
      prompt: options.prompt,
      attachments: await serializeAttachments(options.attachments ?? []),
      fallbackSubmission: await serializeFallback(options.fallbackSubmission, { host, token }),
      browserConfig: {
        ...options.config,
        // Keep old hosts fail-closed for Gemini even when the picker label is unrelated.
        ...(gemini ? { desiredModel: model } : {}),
        inlineCookies: null,
        inlineCookiesSource: null,
      },
      options: {
        model,
        ...(gemini
          ? {
              youtube: runOptions?.youtube,
              geminiShowThoughts: runOptions?.geminiShowThoughts,
              geminiAllowModelFallback: runOptions?.geminiAllowModelFallback,
            }
          : {}),
        heartbeatIntervalMs: options.heartbeatIntervalMs,
        verbose: options.verbose,
        sessionId: options.sessionId,
        followUpPrompts: options.followUpPrompts,
        cancelOnDisconnect: callerSignal ? true : undefined,
        imageOutputRequested,
      },
    };

    const body = Buffer.from(JSON.stringify(payload));
    const { hostname, port } = parseHost(host);

    return new Promise<BrowserRunResult>((resolve, reject) => {
      if (callerSignal?.aborted) {
        reject(new Error("Browser run cancelled before the request was sent."));
        return;
      }
      const transferredArtifacts: TransferredBrowserArtifact[] = [];
      const transferFailures: string[] = [];
      let artifactTransferQueue = Promise.resolve();
      const preferredImagePath = options.generateImagePath ?? options.outputPath;
      let preferredImageIndex = 0;
      let settled = false;
      let resolved: BrowserRunResult | null = null;

      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        callerSignal?.removeEventListener("abort", onCallerAbort);
        reject(error);
      };

      const enqueueArtifact = (descriptor: RemoteArtifactDescriptor) => {
        const displayFilename = sanitizeArtifactFilename(
          String(descriptor?.filename ?? ""),
          "artifact.bin",
        );
        const preferredPath =
          descriptor.kind === "image" && preferredImagePath
            ? resolveSiblingImagePath(
                path.resolve(preferredImagePath),
                preferredImageIndex++,
                path.extname(descriptor.filename).slice(1) || "png",
              )
            : undefined;

        // Allocate sibling paths in stream order and finish each write before starting the next.
        artifactTransferQueue = artifactTransferQueue.then(async () => {
          try {
            const artifact = await transferRemoteArtifact({
              hostname,
              port,
              token,
              descriptor,
              sessionId: options.sessionId,
              preferredPath,
              signal: callerSignal,
              log: options.log,
            });
            transferredArtifacts.push(artifact);
          } catch (error) {
            if (callerSignal?.aborted) {
              fail(new BrowserRunCancelledError());
              return;
            }
            const message = error instanceof Error ? error.message : String(error);
            const fallback = `Oracle captured the browser text response, but bridge artifact transfer failed for ${displayFilename}. Open the ChatGPT browser on the bridge host, download the ZIP/file shown in the current response, and copy it to a cloud-readable path. Reason: ${message}`;
            try {
              options.log?.(`[browser] ${fallback}`);
            } catch {
              // A failing diagnostic sink must not strand later transfers.
              return;
            }
            transferFailures.push(fallback);
          }
        });
      };

      const handleLine = (line: string) => {
        let event: RemoteRunEvent;
        try {
          event = JSON.parse(line) as RemoteRunEvent;
        } catch (error) {
          fail(
            new Error(
              `Failed to parse remote event: ${error instanceof Error ? error.message : String(error)}`,
            ),
          );
          return;
        }
        switch (event.type) {
          case "log":
            options.log?.(event.message);
            break;
          case "error":
            fail(new Error(event.message));
            break;
          case "artifact-progress":
            if (options.verbose) {
              const { artifactId, phase, receivedBytes, totalBytes } = event;
              const progress =
                receivedBytes !== undefined && totalBytes !== undefined
                  ? ` ${receivedBytes}/${totalBytes} bytes`
                  : "";
              options.log?.(`[browser] Artifact ${artifactId} ${phase}${progress}`);
            }
            break;
          case "artifact-ready":
            enqueueArtifact(event.artifact);
            break;
          case "result":
            resolved = event.result;
            break;
        }
      };

      const req = http.request(
        {
          hostname,
          port,
          path: "/runs",
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": body.length,
            ...(token ? { authorization: `Bearer ${token}` } : {}),
          },
        },
        (res) => {
          if (res.statusCode !== 200) {
            collectError(res)
              .then((message) => fail(new Error(message)))
              .catch(fail);
            return;
          }
          res.setEncoding("utf8");
          let buffer = "";
          res.on("data", (chunk: string) => {
            buffer += chunk;
            let newlineIndex = buffer.indexOf("\n");
            while (newlineIndex !== -1) {
              const line = buffer.slice(0, newlineIndex).trim();
              buffer = buffer.slice(newlineIndex + 1);
              if (line) handleLine(line);
              newlineIndex = buffer.indexOf("\n");
            }
          });
          res.on("end", () => {
            void (async () => {
              await artifactTransferQueue;
              if (settled) return;
              if (!resolved) {
                fail(new Error("Remote browser run completed without a result."));
                return;
              }
              if (preferredImagePath) {
                const images = transferredArtifacts.filter((artifact) => artifact.kind === "image");
                if (
                  images.length === 0 ||
                  images.length !== preferredImageIndex ||
                  resolved.warnings?.some(
                    (warning) => warning.code === "remote-image-registration-failed",
                  )
                ) {
                  fail(
                    new Error(
                      "Remote image output was not fully delivered. Inspect the bridge host's generated images and the artifact transfer diagnostics before retrying.",
                    ),
                  );
                  return;
                }
              }
              settled = true;
              callerSignal?.removeEventListener("abort", onCallerAbort);
              resolve(mergeTransferredArtifacts(resolved, transferredArtifacts, transferFailures));
            })().catch(fail);
          });
          res.on("error", fail);
        },
      );
      req.on("error", fail);

      // The host releases the run slot and owned tab on socket disconnect.
      const onCallerAbort = () => {
        req.destroy();
        fail(new BrowserRunCancelledError("Browser run cancelled: the caller aborted."));
      };
      callerSignal?.addEventListener("abort", onCallerAbort, { once: true });

      req.write(body);
      req.end();
    });
  };
}

async function serializeFallback(
  fallback: BrowserRunOptions["fallbackSubmission"],
  remote: RemoteExecutorOptions,
): Promise<RemoteRunPayload["fallbackSubmission"]> {
  if (!fallback) return undefined;
  if (fallback.pendingBundle) {
    const health = await checkRemoteHealth(remote);
    if (!health.ok || health.capabilities?.deferredFallbackBundling !== true) {
      // Older hosts ignore bundle metadata, so send a ready-to-upload fallback.
      const prepared = await materializeStagedFallbackBundle({
        composerText: fallback.prompt,
        attachments: fallback.attachments,
        ...fallback.pendingBundle,
      });
      try {
        return {
          prompt: prepared.composerText,
          attachments: await serializeAttachments(prepared.attachments),
        };
      } finally {
        await rm(path.dirname(prepared.bundled.bundlePath), { recursive: true, force: true });
      }
    }
  }
  return {
    prompt: fallback.prompt,
    attachments: await serializeAttachments(fallback.attachments),
    bundle: fallback.pendingBundle,
  };
}

async function serializeAttachments(
  attachments: BrowserAttachment[],
): Promise<RemoteAttachmentPayload[]> {
  const serialized: RemoteAttachmentPayload[] = [];
  for (const attachment of attachments) {
    // Read the local file upfront so the remote host never touches the caller's filesystem.
    const content = await readFile(attachment.path);
    serialized.push({
      fileName: path.basename(attachment.path),
      displayPath: attachment.displayPath,
      sizeBytes: attachment.sizeBytes,
      contentBase64: content.toString("base64"),
    });
  }
  return serialized;
}

function parseHost(input: string): { hostname: string; port: number } {
  try {
    return parseHostPort(input);
  } catch (error) {
    throw new Error(
      `Invalid remote host: ${input} (${error instanceof Error ? error.message : String(error)})`,
    );
  }
}

async function transferRemoteArtifact(params: {
  hostname: string;
  port: number;
  token?: string;
  descriptor: RemoteArtifactDescriptor;
  sessionId?: string;
  preferredPath?: string;
  log?: BrowserRunOptions["log"];
  signal?: AbortSignal;
}): Promise<TransferredBrowserArtifact> {
  params.signal?.throwIfAborted();
  validateRemoteArtifactDescriptor(params.descriptor);
  const sessionId = params.sessionId ?? params.descriptor.runId;
  const artifactsDir = resolveSessionArtifactsDir(sessionId);
  const filename = sanitizeArtifactFilename(
    params.descriptor.filename,
    `artifact-${params.descriptor.artifactId}.bin`,
  );
  const finalPath = params.preferredPath
    ? path.resolve(params.preferredPath)
    : await resolveUniqueArtifactPath(path.join(artifactsDir, filename));
  await mkdir(path.dirname(finalPath), { recursive: true });
  const partPath = `${finalPath}.part-${params.descriptor.artifactId}`;
  const artifactPath = `/runs/${encodeURIComponent(params.descriptor.runId)}/artifacts/${encodeURIComponent(
    params.descriptor.artifactId,
  )}`;

  params.log?.(`[browser] Transferring artifact ${filename} from bridge host...`);
  await downloadArtifactToFile({
    hostname: params.hostname,
    port: params.port,
    path: artifactPath,
    token: params.token,
    targetPath: partPath,
    descriptor: params.descriptor,
    signal: params.signal,
  }).catch(async (error) => {
    await rm(partPath, { force: true }).catch(() => undefined);
    throw error;
  });

  const fileStat = await stat(partPath);
  if (fileStat.size !== params.descriptor.byteSize) {
    await rm(partPath, { force: true }).catch(() => undefined);
    throw new Error(`size mismatch (${fileStat.size} != ${params.descriptor.byteSize})`);
  }
  const sha256 = await computeFileSha256(partPath);
  if (sha256 !== params.descriptor.sha256) {
    await rm(partPath, { force: true }).catch(() => undefined);
    throw new Error("sha256 mismatch");
  }
  const validation = await validateArtifactFile({
    path: partPath,
    filename,
    mimeType: sanitizeArtifactMimeType(params.descriptor.mimeType),
  });
  if (!validation.ok) {
    await rm(partPath, { force: true }).catch(() => undefined);
    throw new Error(`${validation.type} validation failed: ${validation.error ?? "invalid"}`);
  }

  if (params.signal?.aborted) {
    await rm(partPath, { force: true });
    throw new BrowserRunCancelledError();
  }
  await rename(partPath, finalPath);
  params.log?.(`[browser] Transferred artifact to ${finalPath}`);
  const publishedFilename = path.basename(finalPath);
  const baseArtifact = {
    path: finalPath,
    label: publishedFilename,
    mimeType: sanitizeArtifactMimeType(params.descriptor.mimeType),
    sizeBytes: fileStat.size,
    sourceUrl: "bridge-artifact",
    sha256,
    validation,
    transfer: { status: "completed", bytes: fileStat.size },
    origin: { mode: "bridge" },
    url: "bridge-artifact",
    finalUrl: "bridge-artifact",
  } as const;
  if (params.descriptor.kind === "image") {
    return {
      ...baseArtifact,
      kind: "image",
      ...pickRemoteImageMetadata(params.descriptor.image),
    };
  }
  return {
    ...baseArtifact,
    kind: "file",
    filename: publishedFilename,
  };
}

async function downloadArtifactToFile(params: {
  hostname: string;
  port: number;
  path: string;
  token?: string;
  targetPath: string;
  descriptor: RemoteArtifactDescriptor;
  signal?: AbortSignal;
}): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    const req = http.request(
      {
        hostname: params.hostname,
        port: params.port,
        path: params.path,
        method: "GET",
        signal: params.signal,
        headers: params.token ? { authorization: `Bearer ${params.token}` } : undefined,
      },
      (res) => {
        if (res.statusCode !== 200) {
          collectError(res)
            .then((message) => reject(new Error(message)))
            .catch(reject);
          return;
        }
        const headerSha = String(res.headers["x-oracle-artifact-sha256"] ?? "");
        if (headerSha && headerSha !== params.descriptor.sha256) {
          res.resume();
          reject(new Error("artifact sha256 header mismatch"));
          return;
        }
        const contentLengthHeader = res.headers["content-length"];
        const contentLength =
          typeof contentLengthHeader === "string" ? Number(contentLengthHeader) : undefined;
        if (
          contentLength !== undefined &&
          (!Number.isSafeInteger(contentLength) ||
            contentLength <= 0 ||
            contentLength > MAX_REMOTE_ARTIFACT_BYTES ||
            contentLength !== params.descriptor.byteSize)
        ) {
          res.resume();
          reject(new Error("artifact content-length mismatch"));
          return;
        }
        const output = createWriteStream(params.targetPath, { flags: "wx" });
        let receivedBytes = 0;
        const limiter = new Transform({
          transform(chunk: Buffer, _encoding, callback) {
            receivedBytes += chunk.length;
            if (
              receivedBytes > params.descriptor.byteSize ||
              receivedBytes > MAX_REMOTE_ARTIFACT_BYTES
            ) {
              callback(new Error("artifact exceeded declared size"));
              return;
            }
            callback(null, chunk);
          },
        });
        void pipeline(res, limiter, output).then(() => resolve(), reject);
      },
    );
    req.on("error", reject);
    req.end();
  });
}

function validateRemoteArtifactDescriptor(descriptor: RemoteArtifactDescriptor): void {
  if (
    !descriptor ||
    typeof descriptor !== "object" ||
    (descriptor.kind !== "file" && descriptor.kind !== "image") ||
    typeof descriptor.runId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(descriptor.runId) ||
    typeof descriptor.artifactId !== "string" ||
    !/^[a-zA-Z0-9_-]{1,128}$/.test(descriptor.artifactId) ||
    typeof descriptor.filename !== "string" ||
    !Number.isSafeInteger(descriptor.byteSize) ||
    descriptor.byteSize <= 0 ||
    descriptor.byteSize > MAX_REMOTE_ARTIFACT_BYTES ||
    typeof descriptor.sha256 !== "string" ||
    !/^[a-f0-9]{64}$/.test(descriptor.sha256)
  ) {
    throw new Error("invalid bridge artifact descriptor");
  }
}

function mergeTransferredArtifacts(
  result: BrowserRunResult,
  transferredArtifacts: TransferredBrowserArtifact[],
  transferFailures: string[],
): BrowserRunResult {
  const transferredFiles = transferredArtifacts.filter(
    (artifact): artifact is SavedBrowserFile => artifact.kind === "file",
  );
  const transferredImages = transferredArtifacts.filter(
    (artifact): artifact is SavedBrowserImage => artifact.kind === "image",
  );
  const artifacts = appendArtifacts(result.artifacts, transferredArtifacts);
  const savedFiles = mergeByPath(result.savedFiles, transferredFiles);
  const savedImages = mergeByPath(result.savedImages, transferredImages);
  const warnings = [
    ...(result.warnings ?? []),
    ...transferFailures.map((message) => ({
      code: "remote-artifact-transfer-failed",
      severity: "warning" as const,
      message,
    })),
  ];
  return {
    ...result,
    artifacts,
    savedFiles,
    savedImages,
    warnings: warnings.length > 0 ? warnings : undefined,
  };
}

function mergeByPath<T extends TransferredBrowserArtifact>(
  existing: T[] | undefined,
  additions: T[],
): T[] | undefined {
  const merged = new Map<string, T>();
  for (const item of existing ?? []) merged.set(item.path, item);
  for (const item of additions) merged.set(item.path, item);
  return merged.size ? [...merged.values()] : undefined;
}

function collectError(res: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    res.on("data", (chunk: Buffer | string) => {
      chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
    });
    res.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      try {
        const parsed = JSON.parse(raw);
        resolve(parsed.error ?? `Remote host responded with status ${res.statusCode}`);
      } catch {
        resolve(raw || `Remote host responded with status ${res.statusCode}`);
      }
    });
    res.on("error", reject);
  });
}
