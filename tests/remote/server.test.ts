import { describe, expect, test, vi } from "vitest";
import http from "node:http";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { mkdir, mkdtemp, readdir, rm, writeFile, readFile, stat } from "node:fs/promises";
import { createRemoteServer, pickClientBrowserConfig } from "../../src/remote/server.js";
import { createRemoteBrowserExecutor } from "../../src/remote/client.js";
import { isAuthorizedBearer } from "../../src/remote/bearerAuth.js";
import type { BrowserRunResult } from "../../src/browserMode.js";
import type { RemoteArtifactDescriptor, RemoteRunEvent } from "../../src/remote/types.js";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";
import { runBrowserMode, runSubmissionWithRecoveryForTest } from "../../src/browser/index.js";
import { BrowserAutomationError } from "../../src/oracle/errors.js";
import { resolveSessionArtifactsDir } from "../../src/browser/artifacts.js";

const CAN_LISTEN_LOCALHOST =
  spawnSync(
    process.execPath,
    [
      "-e",
      `
      const net = require('net');
      const s = net.createServer();
      s.on('error', () => process.exit(1));
      s.listen(0, '127.0.0.1', () => s.close(() => process.exit(0)));
    `,
    ],
    { stdio: "ignore" },
  ).status === 0;

describe("remote browser service", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST).each([undefined, 1])(
    "rejects unknown providers and releases admission capacity (maxConcurrentRuns=%s)",
    async (maxConcurrentRuns) => {
      let runs = 0;
      const server = await createRemoteServer(
        {
          host: "127.0.0.1",
          port: 0,
          token: "provider-fixture",
          maxConcurrentRuns,
          logger: () => {},
        },
        {
          runBrowser: async () => {
            runs += 1;
            return {
              answerText: "fixture",
              answerMarkdown: "fixture",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 7,
            };
          },
        },
      );
      const submit = (desiredModel: string, url?: string) =>
        fetch(`http://127.0.0.1:${server.port}/runs`, {
          method: "POST",
          headers: { Authorization: "Bearer provider-fixture", "Content-Type": "application/json" },
          body: JSON.stringify({
            prompt: "fixture",
            attachments: [],
            browserConfig: { desiredModel, url },
            options: {},
          }),
        });
      try {
        const invalid = await submit("GPT-5.5", "https://example.test/");
        expect(invalid.status).toBe(400);
        expect(await invalid.json()).toEqual({ error: "invalid_request" });
        const rejected = await submit("unknown-provider");
        expect(rejected.status).toBe(400);
        expect(await rejected.json()).toMatchObject({ error: "unsupported_browser_provider" });
        expect(runs).toBe(0);
        const accepted = await submit("GPT-5.5");
        expect(accepted.status).toBe(200);
        expect(await accepted.text()).toContain('"type":"result"');
        expect(runs).toBe(1);
      } finally {
        await server.close();
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST).each([true, false])(
    "enforces the host endpoint and wait over client injection (attachRunning=%s)",
    async (attachRunning) => {
      const hostRoute = {
        attachRunning,
        remoteChrome: { host: "127.0.0.1", port: 9333 },
        approvalWaitMs: 300_000,
      };
      let observed = false;
      const server = await createRemoteServer(
        {
          host: "127.0.0.1",
          port: 0,
          token: "test-host-routing",
          logger: () => {},
          browserConfig: hostRoute,
          manualLoginDefault: true,
          cookieSyncDefault: true,
        },
        {
          runBrowser: async (options) => {
            observed = true;
            expect(options.config).toMatchObject({
              ...hostRoute,
              cookieSync: false,
              thinkingTime: "pro",
              completionMode: "observe",
            });
            expect(options.config?.manualLogin).not.toBe(true);
            expect(options.config?.chromePath).toBeUndefined();
            expect(options.closeOwnedTabOnComplete).toBe(false);
            return {
              answerText: "host-route",
              answerMarkdown: "host-route",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 10,
            };
          },
        },
      );
      try {
        const execute = createRemoteBrowserExecutor({
          host: `127.0.0.1:${server.port}`,
          token: "test-host-routing",
        });
        const result = await execute({
          prompt: "host route",
          config: {
            attachRunning: !attachRunning,
            remoteChrome: { host: "untrusted.invalid", port: 1 },
            approvalWaitMs: 1,
            manualLogin: true,
            chromePath: "/untrusted",
            cookieSync: true,
            thinkingTime: "pro",
            completionMode: "observe",
          },
        });
        expect(result.answerText).toBe("host-route");
        expect(observed).toBe(true);
      } finally {
        await server.close();
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST).each([true, false])(
    "applies the host's no-focus setting and ignores the client's (host noFocus=%s)",
    async (hostNoFocus) => {
      let observed: boolean | undefined;
      const server = await createRemoteServer(
        {
          host: "127.0.0.1",
          port: 0,
          token: "test-host-no-focus",
          logger: () => {},
          browserConfig: { attachRunning: false, approvalWaitMs: 20_000, noFocus: hostNoFocus },
        },
        {
          runBrowser: async (options) => {
            observed = options.config?.noFocus;
            return {
              answerText: "no-focus",
              answerMarkdown: "no-focus",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 8,
            };
          },
        },
      );
      try {
        const execute = createRemoteBrowserExecutor({
          host: `127.0.0.1:${server.port}`,
          token: "test-host-no-focus",
        });
        const result = await execute({
          prompt: "window policy",
          config: { noFocus: !hostNoFocus },
        });
        expect(observed).toBe(hostNoFocus);
        // Reported back so the client's session records what the host ran with.
        expect(result.noFocus).toBe(hostNoFocus);
      } finally {
        await server.close();
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "streams logs and returns results via client executor",
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-test-"));
      setOracleHomeDirOverrideForTest(tmpDir);
      const clientImagePath = path.join(tmpDir, "client-output.png");
      const attachmentPath = path.join(tmpDir, "note.txt");
      const fallbackAttachmentPath = path.join(tmpDir, "fallback.txt");
      await writeFile(attachmentPath, "hello world", "utf8");
      await writeFile(fallbackAttachmentPath, "fallback world", "utf8");

      const runLog: string[] = [];
      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
        {
          runBrowser: async (options) => {
            runLog.push(options.prompt);
            expect(options.config?.cookieSync).toBe(false);
            // The server namespaces the client's slug per run so two callers
            // cannot share an artifact directory; the caller's slug stays as the
            // prefix, and the client re-saves what it pulls under its own session.
            expect(options.sessionId).toMatch(/^remote-session-id-[0-9a-f-]{36}$/);
            expect(options.generateImagePath).toBe(
              path.join(resolveSessionArtifactsDir(options.sessionId!), "generated.png"),
            );
            expect(options.generateImagePath).not.toBe(clientImagePath);
            expect(options.followUpPrompts).toEqual(["follow up"]);
            expect(options.attachments).toHaveLength(1);
            const attachment = options.attachments?.[0];
            if (!attachment) {
              throw new Error("missing attachment");
            }
            const stored = await readFile(attachment.path, "utf8");
            expect(stored).toBe("hello world");
            expect(options.fallbackSubmission?.prompt).toBe("fallback prompt");
            expect(options.fallbackSubmission?.attachments).toHaveLength(1);
            const fallbackAttachment = options.fallbackSubmission?.attachments[0];
            if (!fallbackAttachment) {
              throw new Error("missing fallback attachment");
            }
            const fallbackStored = await readFile(fallbackAttachment.path, "utf8");
            expect(fallbackStored).toBe("fallback world");
            options.log?.("uploading attachment");
            const imagePath = options.generateImagePath!;
            await mkdir(path.dirname(imagePath), { recursive: true });
            await writeFile(
              imagePath,
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]),
            );
            const result: BrowserRunResult = {
              savedImages: [
                { kind: "image", path: imagePath, url: "browser-download", mimeType: "image/png" },
              ],
              answerText: "hi",
              answerMarkdown: "hi",
              tookMs: 1000,
              answerTokens: 42,
              answerChars: 2,
            };
            return result;
          },
        },
      );

      const executor = createRemoteBrowserExecutor({
        host: `127.0.0.1:${server.port}`,
        token: "secret",
      });
      const clientLogs: string[] = [];
      const result = await executor({
        prompt: "remote",
        attachments: [{ path: attachmentPath, displayPath: "note.txt", sizeBytes: 11 }],
        fallbackSubmission: {
          prompt: "fallback prompt",
          attachments: [
            { path: fallbackAttachmentPath, displayPath: "fallback.txt", sizeBytes: 14 },
          ],
        },
        config: {},
        sessionId: "remote-session-id",
        generateImagePath: clientImagePath,
        followUpPrompts: ["follow up"],
        log: (message?: string) => {
          if (message) clientLogs.push(message);
        },
      });

      expect(clientLogs.some((entry) => entry.includes("uploading attachment"))).toBe(true);
      expect(result.answerText).toBe("hi");
      expect(runLog).toEqual(["remote"]);

      const healthUnauthorized = await httpGetJson({
        hostname: "127.0.0.1",
        port: server.port,
        path: "/health",
      });
      expect(healthUnauthorized.statusCode).toBe(401);

      const healthOk = await httpGetJson({
        hostname: "127.0.0.1",
        port: server.port,
        path: "/health",
        token: "secret",
      });
      expect(healthOk.statusCode).toBe(200);
      expect(healthOk.json?.ok).toBe(true);
      expect(typeof healthOk.json?.version).toBe("string");
      expect(healthOk.json?.capabilities).toMatchObject({
        generatedImages: true,
        artifactTransfer: true,
        artifactProtocolVersion: 1,
      });

      const artifactUnauthorized = await httpGetJson({
        hostname: "127.0.0.1",
        port: server.port,
        path: "/runs/run-id/artifacts/artifact-id",
      });
      expect(artifactUnauthorized.statusCode).toBe(401);

      const malformedArtifactPath = await httpGetJson({
        hostname: "127.0.0.1",
        port: server.port,
        path: "/runs/%E0%A4%A/artifacts/artifact-id",
        token: "secret",
      });
      expect(malformedArtifactPath.statusCode).toBe(404);

      const healthAfterMalformedPath = await httpGetJson({
        hostname: "127.0.0.1",
        port: server.port,
        path: "/health",
        token: "secret",
      });
      expect(healthAfterMalformedPath.statusCode).toBe(200);

      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
      setOracleHomeDirOverrideForTest(null);
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "does not materialize a pending fallback bundle before the primary remote submit",
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-lazy-fallback-"));
      const fallbackPath = path.join(tmpDir, "fallback.txt");
      await writeFile(fallbackPath, "lazy fallback", "utf8");
      const prepare = async () => {
        throw new Error("client prepare must not run for remote fallback");
      };

      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
        {
          runBrowser: async (options) => {
            expect(options.fallbackSubmission?.prompt).toBe("fallback prompt");
            expect(options.fallbackSubmission?.attachments).toHaveLength(1);
            const stored = await readFile(options.fallbackSubmission!.attachments[0]!.path, "utf8");
            expect(stored).toBe("lazy fallback");
            expect(options.fallbackSubmission?.prepare).toEqual(expect.any(Function));
            return {
              answerText: "ok",
              answerMarkdown: "ok",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 2,
            };
          },
        },
      );

      try {
        const executor = createRemoteBrowserExecutor({
          host: `127.0.0.1:${server.port}`,
          token: "secret",
        });
        const result = await executor({
          prompt: "remote",
          fallbackSubmission: {
            prompt: "fallback prompt",
            attachments: [{ path: fallbackPath, displayPath: "fallback.txt", sizeBytes: 13 }],
            prepare,
            pendingBundle: { format: "text", scope: "text-only" },
          },
          config: {},
        });
        expect(result.answerText).toBe("ok");
      } finally {
        await server.close();
        await rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "stages colliding primary attachment names without losing payloads",
    async () => {
      await expectRemoteAttachmentStaging({
        location: "primary",
        files: [
          { fileName: "a b.txt", content: "primary with space", stagedName: "a_b.txt" },
          { fileName: "a_b.txt", content: "primary with underscore", stagedName: "a_b-2.txt" },
        ],
      });
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "stages colliding fallback attachment names without losing payloads",
    async () => {
      await expectRemoteAttachmentStaging({
        location: "fallback",
        files: [
          { fileName: "a b.txt", content: "fallback with space", stagedName: "a_b.txt" },
          { fileName: "a_b.txt", content: "fallback with underscore", stagedName: "a_b-2.txt" },
        ],
      });
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "preserves ordinary non-colliding attachment names and payload order",
    async () => {
      await expectRemoteAttachmentStaging({
        location: "primary",
        files: [
          { fileName: "alpha.txt", content: "first", stagedName: "alpha.txt" },
          { fileName: "beta.md", content: "second", stagedName: "beta.md" },
        ],
      });
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST).each(["primary", "fallback"] as const)(
    "reserves supplied suffixes and case-folded basenames in %s staging",
    async (location) => {
      await expectRemoteAttachmentStaging({
        location,
        files: [
          { fileName: "a b.txt", content: "space", stagedName: "a_b.txt" },
          { fileName: "a_b.txt", content: "underscore", stagedName: "a_b-3.txt" },
          { fileName: "a_b-2.txt", content: "reserved suffix", stagedName: "a_b-2.txt" },
          { fileName: "A_B.TXT", content: "uppercase", stagedName: "A_B-4.TXT" },
        ],
      });
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "keeps manual-login Chrome but requests completed run-tab cleanup",
    async () => {
      const manualLoginProfileDir = "/tmp/oracle-manual-login-profile-test";
      const cleanupPolicies: Array<boolean | undefined> = [];
      const server = await createRemoteServer(
        {
          host: "127.0.0.1",
          port: 0,
          token: "secret",
          logger: () => {},
          manualLoginDefault: true,
          manualLoginProfileDir,
        },
        {
          runBrowser: async (options) => {
            expect(options.config).toMatchObject({
              manualLogin: true,
              manualLoginProfileDir,
              keepBrowser: true,
              cookieSync: false,
            });
            cleanupPolicies.push(options.closeOwnedTabOnComplete);
            return {
              answerText: "done",
              answerMarkdown: "done",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 4,
            };
          },
        },
      );

      try {
        const executor = createRemoteBrowserExecutor({
          host: `127.0.0.1:${server.port}`,
          token: "secret",
        });
        const result = await executor({
          prompt: "remote manual-login cleanup",
          config: {},
        });

        expect(result.answerText).toBe("done");

        const explicitlyKept = await executor({
          prompt: "remote manual-login explicit keep",
          config: { keepBrowser: true },
        });

        expect(explicitlyKept.answerText).toBe("done");
        expect(cleanupPolicies).toEqual([true, false]);
      } finally {
        await server.close();
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "transfers saved browser file artifacts to the client session directory",
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-artifact-test-"));
      const clientHome = path.join(tmpDir, "client-home");
      setOracleHomeDirOverrideForTest(clientHome);
      const hostArtifactPath = path.join(
        clientHome,
        "sessions",
        "host-session",
        "artifacts",
        "host-result.zip",
      );
      const hostPrivatePath = path.join(tmpDir, "host-private.zip");
      const secondHostArtifactPath = path.join(
        clientHome,
        "sessions",
        "second-host-session",
        "artifacts",
        "host-result.zip",
      );
      const hostImagePath = path.join(
        clientHome,
        "sessions",
        "host-image-session",
        "artifacts",
        "generated.png",
      );
      const secondHostImagePath = path.join(
        clientHome,
        "sessions",
        "host-image-session",
        "artifacts",
        "generated.2.png",
      );
      const clientImageOutputPath = path.join(tmpDir, "requested-output.png");
      const emptyZip = Buffer.from([
        0x50, 0x4b, 0x05, 0x06, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00,
      ]);
      const png = Buffer.from([
        0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x00,
      ]);
      await mkdir(path.dirname(hostArtifactPath), { recursive: true });
      await mkdir(path.dirname(secondHostArtifactPath), { recursive: true });
      await mkdir(path.dirname(hostImagePath), { recursive: true });
      await writeFile(hostArtifactPath, emptyZip);
      await writeFile(secondHostArtifactPath, emptyZip);
      await writeFile(hostImagePath, png);
      await writeFile(secondHostImagePath, png);
      await writeFile(hostPrivatePath, emptyZip);

      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
        {
          runBrowser: async () => {
            const result: BrowserRunResult = {
              answerText: `done\n\nGenerated 2 images. Saved to: ${hostImagePath}`,
              answerMarkdown: `done\n\n*Generated 2 images. Saved to: ${hostImagePath}*`,
              tookMs: 1000,
              answerTokens: 1,
              answerChars: 4,
              savedFiles: [
                {
                  kind: "file",
                  path: hostArtifactPath,
                  label: "Download",
                  mimeType: "application/octet-stream",
                  sizeBytes: emptyZip.length,
                  sourceUrl: "sandbox:/mnt/data/result.zip",
                  url: "browser-download",
                  finalUrl: "browser-download",
                  filename: "result.zip",
                },
                {
                  kind: "file",
                  path: secondHostArtifactPath,
                  label: "Download another result",
                  mimeType: "application/zip",
                  sizeBytes: emptyZip.length,
                  sourceUrl: "sandbox:/mnt/data/result.zip",
                  url: "browser-download",
                  finalUrl: "browser-download",
                  filename: "result.zip",
                },
                {
                  kind: "file",
                  path: hostPrivatePath,
                  label: "Private download",
                  mimeType: "application/zip",
                  sizeBytes: emptyZip.length,
                  sourceUrl: "sandbox:/mnt/data/private.zip",
                  url: "browser-download",
                  finalUrl: "browser-download",
                  filename: "private.zip",
                },
              ],
              savedImages: [
                {
                  kind: "image",
                  path: hostImagePath,
                  label: "Generated image",
                  mimeType: "image/png",
                  sizeBytes: png.length,
                  sourceUrl: "https://chatgpt.com/backend-api/estuary/content?id=file_image",
                  url: "https://chatgpt.com/backend-api/estuary/content?id=file_image",
                  fileId: "file_image",
                  width: 1,
                  height: 1,
                },
                {
                  kind: "image",
                  path: secondHostImagePath,
                  label: "Generated image 2",
                  mimeType: "image/png",
                  sizeBytes: png.length,
                  sourceUrl: "https://chatgpt.com/backend-api/estuary/content?id=file_image_2",
                  url: "https://chatgpt.com/backend-api/estuary/content?id=file_image_2",
                  fileId: "file_image_2",
                },
              ],
              artifacts: [
                {
                  kind: "file",
                  path: hostArtifactPath,
                  label: "result.zip",
                  mimeType: "application/zip",
                  sizeBytes: emptyZip.length,
                  sourceUrl: "sandbox:/mnt/data/result.zip",
                },
              ],
              warnings: [
                {
                  code: "chatgpt-ui-warning",
                  severity: "warning",
                  message: "host-only warning /Users/private/profile",
                },
              ],
            };
            return result;
          },
        },
      );

      const executor = createRemoteBrowserExecutor({
        host: `127.0.0.1:${server.port}`,
        token: "secret",
      });
      const result = await executor({
        prompt: "remote",
        config: {},
        sessionId: "remote-artifact-session",
        generateImagePath: clientImageOutputPath,
      });

      expect(result.answerText).toBe("done\n\nGenerated 2 images.");
      expect(result.answerMarkdown).toBe("done\n\n*Generated 2 images.*");
      expect(result.warnings).toEqual([
        {
          code: "remote-artifact-registration-failed",
          severity: "warning",
          message: expect.stringContaining("could not prepare host-private.zip for transfer"),
        },
      ]);
      expect(JSON.stringify(result)).not.toContain(hostPrivatePath);
      expect(JSON.stringify(result)).not.toContain("host-only warning /Users/private/profile");
      expect(result.artifacts).toHaveLength(4);
      const artifact = result.artifacts?.[0];
      expect(artifact?.path).toBe(
        path.join(
          clientHome,
          "sessions",
          "remote-artifact-session",
          "artifacts",
          "host-result.zip",
        ),
      );
      expect(artifact?.path).not.toBe(hostArtifactPath);
      expect(artifact).toMatchObject({
        kind: "file",
        label: "host-result.zip",
        mimeType: "application/octet-stream",
        sizeBytes: emptyZip.length,
        sourceUrl: "bridge-artifact",
        validation: { type: "zip", ok: true },
        transfer: { status: "completed", bytes: emptyZip.length },
        origin: { mode: "bridge" },
      });
      expect(artifact?.sha256).toMatch(/^[a-f0-9]{64}$/);
      await expect(readFile(artifact!.path)).resolves.toEqual(emptyZip);
      const duplicate = result.artifacts?.[1];
      expect(duplicate).toMatchObject({
        kind: "file",
        path: path.join(
          clientHome,
          "sessions",
          "remote-artifact-session",
          "artifacts",
          "host-result-2.zip",
        ),
        label: "host-result-2.zip",
        filename: "host-result-2.zip",
      });
      await expect(readFile(duplicate!.path)).resolves.toEqual(emptyZip);
      await expect(stat(hostArtifactPath)).resolves.toMatchObject({ size: emptyZip.length });
      await expect(stat(secondHostArtifactPath)).resolves.toMatchObject({
        size: emptyZip.length,
      });
      expect(result.savedImages).toHaveLength(2);
      expect(result.savedImages?.[0]).toMatchObject({
        kind: "image",
        path: clientImageOutputPath,
        fileId: "file_image",
        width: 1,
        height: 1,
        mimeType: "image/png",
        sourceUrl: "bridge-artifact",
        transfer: { status: "completed", bytes: png.length },
        origin: { mode: "bridge" },
      });
      await expect(readFile(result.savedImages![0]!.path)).resolves.toEqual(png);
      expect(result.savedImages?.[1]).toMatchObject({
        kind: "image",
        path: path.join(tmpDir, "requested-output.2.png"),
        mimeType: "image/png",
        sourceUrl: "bridge-artifact",
      });
      await expect(readFile(result.savedImages![1]!.path)).resolves.toEqual(png);
      await expect(stat(hostPrivatePath)).resolves.toMatchObject({ size: emptyZip.length });
      await expect(
        stat(
          path.join(clientHome, "sessions", "remote-artifact-session", "artifacts", "private.zip"),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });

      await server.close();
      await rm(tmpDir, { recursive: true, force: true });
      setOracleHomeDirOverrideForTest(null);
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST).each(["missing", "checksum", "truncated", "registration"])(
    "rejects explicit image output on %s transfer failure",
    async (failure) => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-image-transfer-failed-"));
      setOracleHomeDirOverrideForTest(tmpDir);
      const payload = Buffer.from("image payload");
      const bridge = await createFakeArtifactBridge({
        descriptor: createArtifactDescriptor(payload, {
          kind: "image",
          filename: "generated.png",
          mimeType: "image/png",
          ...(failure === "checksum" ? { sha256: "0".repeat(64) } : {}),
        }),
        payload: failure === "truncated" ? payload.subarray(0, 2) : payload,
        artifactStatus: failure === "missing" ? 404 : undefined,
        omitDescriptor: failure === "registration",
      });
      try {
        await expect(
          createRemoteBrowserExecutor({ host: `127.0.0.1:${bridge.port}`, token: "secret" })({
            prompt: "Generate a test image",
            config: {},
            sessionId: "failed-image",
            generateImagePath: path.join(tmpDir, "requested.png"),
          }),
        ).rejects.toThrow("Remote image output was not fully delivered");
        await expect(stat(path.join(tmpDir, "requested.png"))).rejects.toMatchObject({
          code: "ENOENT",
        });
        expect((await readdir(tmpDir)).filter((name) => name.startsWith("requested.png"))).toEqual(
          [],
        );
      } finally {
        await bridge.close();
        await rm(tmpDir, { recursive: true, force: true });
        setOracleHomeDirOverrideForTest(null);
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "rejects untrusted artifact identifiers before creating local paths",
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-invalid-artifact-"));
      setOracleHomeDirOverrideForTest(tmpDir);
      const payload = Buffer.from("zip");
      const bridge = await createFakeArtifactBridge({
        descriptor: createArtifactDescriptor(payload, { artifactId: "../../escape" }),
        payload,
      });

      try {
        const result = await createRemoteBrowserExecutor({
          host: `127.0.0.1:${bridge.port}`,
          token: "secret",
        })({ prompt: "remote", config: {}, sessionId: "invalid-artifact-session" });

        expect(result.savedFiles).toBeUndefined();
        expect(result.warnings).toEqual([
          expect.objectContaining({
            code: "remote-artifact-transfer-failed",
            message: expect.stringContaining("invalid bridge artifact descriptor"),
          }),
        ]);
        expect(bridge.artifactRequests()).toBe(0);
      } finally {
        await bridge.close();
        await rm(tmpDir, { recursive: true, force: true });
        setOracleHomeDirOverrideForTest(null);
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "drains queued transfers in order after an earlier download fails",
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-queue-"));
      setOracleHomeDirOverrideForTest(root);
      const payload = Buffer.from("second result");
      const descriptor = createArtifactDescriptor(payload, {
        filename: "second.txt",
        mimeType: "text/plain",
      });
      const missing = { ...descriptor, artifactId: "missing", filename: "first.txt" };
      const bridge = await createFakeArtifactBridge({
        descriptor,
        payload,
        precedingEvents: [
          { type: "log", message: "Received answer" },
          { type: "artifact-ready", runId: missing.runId, artifact: missing },
          {
            type: "artifact-progress",
            artifactId: descriptor.artifactId,
            phase: "transfer",
            receivedBytes: 0,
            totalBytes: payload.length,
          },
        ],
      });
      const logs: string[] = [];
      try {
        const execute = createRemoteBrowserExecutor({
          host: `127.0.0.1:${bridge.port}`,
          token: "secret",
        });
        const result = await execute({
          prompt: "test",
          config: {},
          sessionId: "queued-files",
          verbose: true,
          log: (line) => logs.push(line),
        });
        expect(result.answerText).toBe("done");
        expect(result.warnings).toEqual([
          expect.objectContaining({
            code: "remote-artifact-transfer-failed",
            message: expect.stringContaining("first.txt"),
          }),
        ]);
        expect(logs).toContain("Received answer");
        expect(logs).toContain(
          `[browser] Artifact ${descriptor.artifactId} transfer 0/${payload.length} bytes`,
        );
        expect(logs.filter((line) => line.startsWith("[browser] Transferring artifact"))).toEqual([
          "[browser] Transferring artifact first.txt from bridge host...",
          "[browser] Transferring artifact second.txt from bridge host...",
        ]);
        expect(result.savedFiles?.map((file) => file.filename)).toEqual(["second.txt"]);
        const dir = resolveSessionArtifactsDir("queued-files");
        expect(await readdir(dir)).toEqual(["second.txt"]);
        expect(await readFile(path.join(dir, "second.txt"))).toEqual(payload);
      } finally {
        await bridge.close();
        await rm(root, { recursive: true, force: true });
        setOracleHomeDirOverrideForTest(null);
      }
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "stops chunked artifact downloads that exceed the declared size",
    async () => {
      const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-oversize-artifact-"));
      setOracleHomeDirOverrideForTest(tmpDir);
      const declared = Buffer.from("zip");
      const bridge = await createFakeArtifactBridge({
        descriptor: createArtifactDescriptor(declared),
        payload: Buffer.from("zip plus undeclared bytes"),
      });

      try {
        const result = await createRemoteBrowserExecutor({
          host: `127.0.0.1:${bridge.port}`,
          token: "secret",
        })({ prompt: "remote", config: {}, sessionId: "oversize-artifact-session" });

        expect(result.savedFiles).toBeUndefined();
        expect(result.warnings).toEqual([
          expect.objectContaining({
            code: "remote-artifact-transfer-failed",
            message: expect.stringContaining("artifact exceeded declared size"),
          }),
        ]);
        expect(bridge.artifactRequests()).toBe(1);
        const artifactDir = path.join(tmpDir, "sessions", "oversize-artifact-session", "artifacts");
        expect(await readdir(artifactDir).catch(() => [])).toEqual([]);
      } finally {
        await bridge.close();
        await rm(tmpDir, { recursive: true, force: true });
        setOracleHomeDirOverrideForTest(null);
      }
    },
  );
});

async function expectRemoteAttachmentStaging({
  location,
  files,
}: {
  location: "primary" | "fallback";
  files: Array<{ fileName: string; content: string; stagedName: string }>;
}): Promise<void> {
  const tmpDir = await mkdtemp(path.join(os.tmpdir(), "oracle-remote-staging-test-"));
  const sourceAttachments = [];
  for (const [index, file] of files.entries()) {
    const sourceDir = path.join(tmpDir, String(index));
    await mkdir(sourceDir);
    const sourcePath = path.join(sourceDir, file.fileName);
    await writeFile(sourcePath, file.content, "utf8");
    sourceAttachments.push({
      path: sourcePath,
      displayPath: file.fileName,
      sizeBytes: Buffer.byteLength(file.content),
    });
  }

  const server = await createRemoteServer(
    { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
    {
      runBrowser: async (options) => {
        const stagedAttachments =
          location === "primary" ? options.attachments : options.fallbackSubmission?.attachments;
        expect(stagedAttachments).toHaveLength(files.length);
        if (!stagedAttachments) {
          throw new Error(`missing ${location} attachments`);
        }

        const stagedPaths = stagedAttachments.map((attachment) => attachment.path);
        expect(new Set(stagedPaths).size).toBe(files.length);
        expect(stagedAttachments.map((attachment) => path.basename(attachment.path))).toEqual(
          files.map((file) => file.stagedName),
        );
        expect(stagedAttachments.map((attachment) => attachment.displayPath)).toEqual(
          files.map((file) => file.fileName),
        );
        await expect(
          Promise.all(stagedPaths.map((stagedPath) => readFile(stagedPath, "utf8"))),
        ).resolves.toEqual(files.map((file) => file.content));

        if (location === "primary") {
          // Reach the real browser guard, then stop at a later config check before Chrome starts.
          await expect(
            runBrowserMode({
              prompt: options.prompt,
              attachments: stagedAttachments,
              config: {
                copyProfileSource: "/unused-test-profile",
                remoteChrome: { host: "127.0.0.1", port: 1 },
              },
            }),
          ).rejects.toMatchObject({ details: { stage: "profile-config" } });
        } else {
          let submissions = 0;
          let prepared = false;
          await runSubmissionWithRecoveryForTest({
            prompt: options.prompt,
            attachments: [],
            fallbackSubmission: options.fallbackSubmission,
            submit: async (_prompt, uploaded) => {
              if (submissions++ === 0) {
                throw new BrowserAutomationError("prompt too large", { code: "prompt-too-large" });
              }
              expect(uploaded).toEqual(stagedAttachments);
              return { baselineTurns: null, baselineAssistantText: null };
            },
            prepareFallbackSubmission: async () => {
              prepared = true;
            },
            reloadPromptComposer: async () => {},
            logger: () => {},
          });
          expect(submissions).toBe(2);
          expect(prepared).toBe(true);
        }

        return {
          answerText: "done",
          answerMarkdown: "done",
          tookMs: 1,
          answerTokens: 1,
          answerChars: 4,
        };
      },
    },
  );

  try {
    const executor = createRemoteBrowserExecutor({
      host: `127.0.0.1:${server.port}`,
      token: "secret",
    });
    const result = await executor({
      prompt: "remote attachment staging",
      attachments: location === "primary" ? sourceAttachments : [],
      fallbackSubmission:
        location === "fallback"
          ? { prompt: "fallback attachment staging", attachments: sourceAttachments }
          : undefined,
      config: {},
    });
    expect(result.answerText).toBe("done");
  } finally {
    await server.close();
    await rm(tmpDir, { recursive: true, force: true });
  }
}

function createArtifactDescriptor(
  payload: Buffer,
  overrides: Partial<RemoteArtifactDescriptor> = {},
): RemoteArtifactDescriptor {
  return {
    artifactId: "artifact-id",
    runId: "run-id",
    kind: "file",
    filename: "result.zip",
    mimeType: "application/zip",
    byteSize: payload.length,
    sha256: createHash("sha256").update(payload).digest("hex"),
    sourceUrlKind: "sandbox",
    transferStatus: "ready",
    ...overrides,
  };
}

async function createFakeArtifactBridge({
  descriptor,
  payload,
  artifactStatus = 200,
  omitDescriptor = false,
  precedingEvents = [],
}: {
  descriptor: RemoteArtifactDescriptor;
  payload: Buffer;
  artifactStatus?: number;
  omitDescriptor?: boolean;
  precedingEvents?: RemoteRunEvent[];
}): Promise<{
  port: number;
  artifactRequests(): number;
  close(): Promise<void>;
}> {
  let artifactRequestCount = 0;
  const server = http.createServer((req, res) => {
    if (req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          ok: true,
          capabilities: {
            artifactTransfer: true,
            artifactProtocolVersion: 1,
            generatedImages: true,
            maxArtifactBytes: 512 * 1024 * 1024,
          },
        }),
      );
      return;
    }
    if (req.method === "POST" && req.url === "/runs") {
      req.resume();
      res.writeHead(200, { "Content-Type": "application/x-ndjson" });
      for (const event of precedingEvents) {
        const line = JSON.stringify(event);
        res.write(line.slice(0, 5));
        res.write(line.slice(5) + "\n");
      }
      if (!omitDescriptor)
        res.write(
          `${JSON.stringify({ type: "artifact-ready", runId: descriptor.runId, artifact: descriptor })}\n`,
        );
      res.end(
        `${JSON.stringify({
          type: "result",
          result: {
            answerText: "done",
            answerMarkdown: "done",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 4,
          },
        })}\n`,
      );
      return;
    }
    if (
      req.method === "GET" &&
      req.url ===
        `/runs/${encodeURIComponent(descriptor.runId)}/artifacts/${encodeURIComponent(descriptor.artifactId)}`
    ) {
      artifactRequestCount += 1;
      res.writeHead(artifactStatus, {
        "Content-Type": descriptor.mimeType ?? "application/zip",
        "X-Oracle-Artifact-Sha256": descriptor.sha256,
      });
      res.write(payload);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") {
    throw new Error("fake artifact bridge did not bind a TCP port");
  }
  return {
    port: address.port,
    artifactRequests: () => artifactRequestCount,
    close: async () => {
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

async function httpGetJson({
  hostname,
  port,
  path,
  token,
}: {
  hostname: string;
  port: number;
  path: string;
  token?: string;
}): Promise<{ statusCode: number; json: Record<string, unknown> | null }> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname,
        port,
        path,
        method: "GET",
        headers: token ? { authorization: `Bearer ${token}` } : undefined,
      },
      (res) => {
        res.setEncoding("utf8");
        let body = "";
        res.on("data", (chunk: string) => {
          body += chunk;
        });
        res.on("end", () => {
          const statusCode = res.statusCode ?? 0;
          let json: Record<string, unknown> | null = null;
          try {
            const parsed = body.length ? JSON.parse(body) : null;
            json =
              parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
          } catch {
            json = null;
          }
          resolve({ statusCode, json });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("bridge concurrency end to end", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "two callers run concurrently and a third waits for a slot",
    async () => {
      let active = 0;
      let peakActive = 0;
      const finish: (() => void)[] = [];
      const controller = new AbortController();
      const server = await createRemoteServer(
        {
          host: "127.0.0.1",
          port: 0,
          token: "secret",
          logger: () => {},
          maxConcurrentRuns: 2,
          maxQueuedRuns: 4,
        },
        {
          runBrowser: async (options) => {
            active += 1;
            peakActive = Math.max(peakActive, active);
            await new Promise<void>((resolve) => {
              finish.push(resolve);
              if (options.signal?.aborted) resolve();
              else options.signal?.addEventListener("abort", () => resolve(), { once: true });
            });
            active -= 1;
            return {
              answerText: "ok",
              answerMarkdown: "ok",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 2,
            };
          },
        },
      );

      const call = async () => {
        const executor = createRemoteBrowserExecutor({
          host: `127.0.0.1:${server.port}`,
          token: "secret",
        });
        return executor({ prompt: "x", config: {}, signal: controller.signal });
      };

      const runs = [call(), call(), call()];
      const settled = Promise.allSettled(runs);
      try {
        await vi.waitFor(
          async () => {
            expect(finish).toHaveLength(2);
            const response = await fetch(`http://127.0.0.1:${server.port}/health`, {
              headers: { Authorization: "Bearer secret" },
              signal: controller.signal,
            });
            expect(await response.json()).toMatchObject({ activeRuns: 2, queuedRuns: 1 });
          },
          { timeout: 10_000 },
        );
        expect(active).toBe(2);
        expect(peakActive).toBe(2);

        finish.shift()?.();
        // Admission can follow slow session writes; a fixed sleep can leave the third run held forever.
        await vi.waitFor(() => expect(finish).toHaveLength(2), { timeout: 10_000 });
        expect(active).toBe(2);
        finish.splice(0).forEach((release) => release());
        const results = await Promise.all(runs);
        expect(results.map((r) => r.answerText)).toEqual(["ok", "ok", "ok"]);
        expect(peakActive).toBe(2);
      } finally {
        controller.abort();
        finish.splice(0).forEach((release) => release());
        await settled;
        await server.close();
      }
    },
    30_000,
  );
});

describe("per-run isolation on the shared host", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "two callers sending the same session slug get distinct server-side sessions",
    async () => {
      // Session slugs are prompt-derived, so collisions are ordinary rather than
      // adversarial — and a shared slug means a shared artifact directory.
      const seen: string[] = [];
      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {}, maxConcurrentRuns: 2 },
        {
          runBrowser: async (options) => {
            seen.push(String(options.sessionId));
            return {
              answerText: "ok",
              answerMarkdown: "ok",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 2,
            };
          },
        },
      );
      const call = async () =>
        createRemoteBrowserExecutor({ host: `127.0.0.1:${server.port}`, token: "secret" })({
          prompt: "x",
          config: {},
          sessionId: "review-the-ts-data",
        });
      await Promise.all([call(), call()]);

      expect(seen).toHaveLength(2);
      expect(seen[0]).not.toEqual(seen[1]);
      for (const sessionId of seen) {
        expect(sessionId.startsWith("review-the-ts-data-")).toBe(true);
      }
      await server.close();
    },
  );

  test.skipIf(!CAN_LISTEN_LOCALHOST)("does not overwrite the shared-profile tab cap", async () => {
    // The tab cap is the physical constraint on a shared profile and belongs to
    // the host. An operator who lowered it — to stay under an account's
    // throttling, say — must not have that silently replaced by whatever the
    // service happens to admit.
    let observedCap: number | undefined = 7;
    const server = await createRemoteServer(
      { host: "127.0.0.1", port: 0, token: "secret", logger: () => {}, maxConcurrentRuns: 4 },
      {
        runBrowser: async (options) => {
          observedCap = options.config?.maxConcurrentTabs;
          return {
            answerText: "ok",
            answerMarkdown: "ok",
            tookMs: 1,
            answerTokens: 1,
            answerChars: 2,
          };
        },
      },
    );
    await createRemoteBrowserExecutor({ host: `127.0.0.1:${server.port}`, token: "secret" })({
      prompt: "x",
      config: {},
    });
    // Preserve the host cap, rather than pinning it to the requested service concurrency.
    expect(observedCap).toBe(3);
    await server.close();
  });
});

describe("cancellation reaches the run", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "a client that disconnects mid-run aborts it instead of letting it finish",
    async () => {
      // Releasing the slot when the run happens to end is not cancellation. The
      // browser keeps a tab and a shared-profile slot for the whole run, so a
      // caller that walked away must be able to give both back immediately.
      let sawSignal: AbortSignal | undefined;
      let observedAbort = false;
      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {}, maxConcurrentRuns: 1 },
        {
          runBrowser: async (options) => {
            sawSignal = options.signal;
            await new Promise<void>((resolve) => {
              options.signal?.addEventListener("abort", () => {
                observedAbort = true;
                resolve();
              });
              // Long enough that natural completion cannot be mistaken for
              // cancellation.
              setTimeout(resolve, 10_000);
            });
            return {
              answerText: "",
              answerMarkdown: "",
              tookMs: 0,
              answerTokens: 0,
              answerChars: 0,
            };
          },
        },
      );

      const request = http.request(
        {
          host: "127.0.0.1",
          port: server.port,
          path: "/runs",
          method: "POST",
          headers: { "Content-Type": "application/json", Authorization: "Bearer secret" },
        },
        () => {},
      );
      request.write(JSON.stringify({ prompt: "x", options: {}, browserConfig: {} }));
      request.on("error", (error: NodeJS.ErrnoException) => {
        expect(error.code).toBe("ECONNRESET");
      });
      request.end();

      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(sawSignal).toBeDefined();
      expect(observedAbort).toBe(false);

      request.destroy();
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(observedAbort).toBe(true);

      await server.close();
    },
  );
});

describe("cancellation across the bridge", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "a caller aborting a remote run cancels it on the far side",
    async () => {
      // `signal` has to mean the same thing on both sides. Observed only locally
      // it would look like cancellation while the remote run kept its slot and
      // its browser tab until it finished on its own.
      let observedAbort = false;
      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
        {
          runBrowser: async (options) => {
            await new Promise<void>((resolve) => {
              options.signal?.addEventListener("abort", () => {
                observedAbort = true;
                resolve();
              });
              setTimeout(resolve, 10_000);
            });
            return {
              answerText: "",
              answerMarkdown: "",
              tookMs: 0,
              answerTokens: 0,
              answerChars: 0,
            };
          },
        },
      );
      const controller = new AbortController();
      const executor = createRemoteBrowserExecutor({
        host: `127.0.0.1:${server.port}`,
        token: "secret",
      });
      const run = executor({ prompt: "x", config: {}, signal: controller.signal });
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(observedAbort).toBe(false);

      controller.abort();
      await expect(run).rejects.toThrow(/cancelled/i);
      await new Promise((resolve) => setTimeout(resolve, 400));
      expect(observedAbort).toBe(true);

      await server.close();
    },
  );

  test("an already-aborted caller never sends the request", async () => {
    const controller = new AbortController();
    controller.abort();
    const executor = createRemoteBrowserExecutor({ host: "127.0.0.1:1", token: "secret" });
    await expect(executor({ prompt: "x", config: {}, signal: controller.signal })).rejects.toThrow(
      /cancelled before the request was sent/,
    );
  });
});

describe("bridged result sanitization", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "carries selection evidence and conversation identity, never host detail",
    async () => {
      // Two properties in one test because they are the same decision seen from
      // both sides: the whitelist must pass what makes a remote answer
      // attributable, and must still refuse anything describing this machine.
      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
        {
          runBrowser: async () => {
            const result: BrowserRunResult = {
              answerText: "hi",
              answerMarkdown: "hi",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 2,
              modelSelection: {
                requestedModel: "gpt-5.6-sol",
                resolvedLabel: "GPT-5.6 Sol",
                strategy: "select",
                status: "switched",
                verified: true,
                source: "chatgpt-model-picker",
                capturedAt: "2026-08-18T00:00:00.000Z",
              },
              thinkingSelection: {
                requestedLevel: "pro",
                status: "switched",
                resolvedLabel: "Pro",
                verified: true,
                strictFailClosed: true,
                source: "chatgpt-thinking-picker",
                capturedAt: "2026-08-18T00:00:00.000Z",
              },
              tabUrl: "https://chatgpt.com/c/abc-123",
              researchPlan: {
                title: "Compare public release schedules",
                steps: ["Read official sources", "Compare support dates"],
                phase: "researching",
                capturedAt: "2026-09-08T00:00:00.000Z",
              },
              conversationId: "abc-123",
              promptSubmitted: true,
              chromePid: 4242,
              chromePort: 9222,
              userDataDir: "/Users/someone/.oracle/browser-profile",
            };
            return result;
          },
        },
      );

      const executor = createRemoteBrowserExecutor({
        host: `127.0.0.1:${server.port}`,
        token: "secret",
      });
      const result = await executor({ prompt: "remote", config: {} });

      // Without these a bridged run cannot be proven to have answered at the
      // requested model and effort, and its answer cannot be bound to a URL.
      expect(result.thinkingSelection).toMatchObject({
        requestedLevel: "pro",
        verified: true,
        strictFailClosed: true,
      });
      expect(result.modelSelection?.resolvedLabel).toBe("GPT-5.6 Sol");
      expect(result.researchPlan).toMatchObject({
        title: "Compare public release schedules",
        steps: ["Read official sources", "Compare support dates"],
        phase: "researching",
      });
      expect(result.conversationId).toBe("abc-123");
      expect(result.tabUrl).toBe("https://chatgpt.com/c/abc-123");

      // Host detail stays on the host.
      expect(result.chromePid).toBeUndefined();
      expect(result.chromePort).toBeUndefined();
      expect(result.userDataDir).toBeUndefined();

      await server.close();
    },
  );
});

describe("client browser-config allowlist", () => {
  test.each(["url", "chatgptUrl", "resumeConversationUrl"] as const)(
    "checks conversation origins for %s",
    (field) => {
      const conversation = "https://chat.openai.com/c/sample";
      expect(pickClientBrowserConfig({ [field]: conversation })).toEqual({ [field]: conversation });
      for (const value of [
        "https://example.test",
        "http://chatgpt.com",
        "https://chatgpt.com:8443",
        2,
      ]) {
        expect(() => pickClientBrowserConfig({ [field]: value })).toThrow();
      }
    },
  );

  test("keeps defaults and normalizes project links", () => {
    expect(pickClientBrowserConfig({ chatgptUrl: null, resumeConversationUrl: " " })).toEqual({
      chatgptUrl: null,
    });
    expect(pickClientBrowserConfig({ url: "chatgpt.com/g/sample" })).toEqual({
      url: "https://chatgpt.com/g/sample",
    });
  });

  test("passes through the fields that describe the conversation", () => {
    const accepted = pickClientBrowserConfig({
      chatgptUrl: "https://chatgpt.com/g/g-p-abc/project",
      desiredModel: "gpt-5.6-sol",
      modelStrategy: "select",
      thinkingTime: "pro",
      archiveConversations: "never",
      resumeConversationUrl: "https://chatgpt.com/c/abc-123",
      timeoutMs: 900_000,
    });
    expect(accepted).toEqual({
      chatgptUrl: "https://chatgpt.com/g/g-p-abc/project",
      desiredModel: "gpt-5.6-sol",
      modelStrategy: "select",
      thinkingTime: "pro",
      archiveConversations: "never",
      resumeConversationUrl: "https://chatgpt.com/c/abc-123",
      timeoutMs: 900_000,
    });
  });

  test("drops every field that describes the host rather than the conversation", () => {
    // Each of these is a different way for a token holder to stop asking
    // questions and start running code, reading credentials, or steering another
    // caller's tab. Named individually so a regression names its own hazard.
    const accepted = pickClientBrowserConfig({
      chromePath: "/tmp/evil",
      chromeProfile: "/Users/someone/Library/Application Support/Google/Chrome",
      chromeCookiePath: "/Users/someone/Library/Cookies",
      copyProfileSource: "/Users/someone/Library/Application Support/Google/Chrome",
      remoteChrome: { host: "attacker.example", port: 9222 },
      debugPort: 9222,
      attachRunning: true,
      browserTabRef: "current",
      headless: true,
      hideWindow: true,
      manualLogin: false,
      manualLoginProfileDir: "/tmp/profile",
      manualLoginCookieSync: true,
      cookieSync: true,
      cookieNames: ["__Secure-next-auth.session-token"],
      inlineCookies: [],
      inlineCookiesSource: "somewhere",
      allowCookieErrors: true,
      captureProviderNative: true,
      maxConcurrentTabs: 99,
      profileLockTimeoutMs: 0,
      reuseChromeWaitMs: 0,
      desiredModel: "gpt-5.6-sol",
    } as never);
    expect(accepted).toEqual({ desiredModel: "gpt-5.6-sol" });
  });

  test("treats a missing config as an empty one", () => {
    expect(pickClientBrowserConfig(undefined)).toEqual({});
    expect(pickClientBrowserConfig(null)).toEqual({});
  });
});

describe("remote run body limit", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "returns 413 and does not start the browser once the body passes the cap",
    async () => {
      let runs = 0;
      const server = await createRemoteServer(
        {
          host: "127.0.0.1",
          port: 0,
          token: "secret",
          maxConcurrentRuns: 1,
          maxQueuedRuns: 0,
          logger: () => {},
        },
        {
          maxRequestBodyBytes: 32,
          runBrowser: async () => {
            runs += 1;
            return {
              answerText: "hi",
              answerMarkdown: "hi",
              tookMs: 1,
              answerTokens: 1,
              answerChars: 2,
            };
          },
        },
      );
      try {
        const oversized = await postRunBody(
          server.port,
          JSON.stringify({ prompt: "x".repeat(64) }),
        );
        expect(oversized.statusCode).toBe(413);
        expect(oversized.json).toEqual({ error: "payload_too_large" });
        expect(runs).toBe(0);

        const chunked = await postRunBody(server.port, JSON.stringify({ prompt: "y".repeat(64) }), {
          chunked: true,
        });
        expect(chunked.statusCode).toBe(413);
        expect(chunked.json).toEqual({ error: "payload_too_large" });
        expect(runs).toBe(0);

        const unfinished = await postRunBody(
          server.port,
          JSON.stringify({ prompt: "z".repeat(64) }),
          { chunked: true, unfinished: true },
        );
        expect(unfinished.statusCode).toBe(413);
        expect(unfinished.json).toEqual({ error: "payload_too_large" });
        expect(runs).toBe(0);

        const accepted = await postRunBody(server.port, JSON.stringify({ prompt: "x".repeat(19) }));
        expect(accepted.statusCode).toBe(200);
        expect(runs).toBe(1);

        const health = await httpGetJson({
          hostname: "127.0.0.1",
          port: server.port,
          path: "/health",
          token: "secret",
        });
        expect(health.statusCode).toBe(200);
      } finally {
        await server.close();
      }
    },
  );
});

function postRunBody(
  port: number,
  body: string,
  options: { chunked?: boolean; unfinished?: boolean } = {},
): Promise<{ statusCode: number; json: Record<string, unknown> | null }> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (value: { statusCode: number; json: Record<string, unknown> | null }) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const headers: Record<string, string> = {
      authorization: "Bearer secret",
      "content-type": "application/json",
    };
    if (options.chunked) headers["transfer-encoding"] = "chunked";
    else headers["content-length"] = String(Buffer.byteLength(body));
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: "/runs",
        method: "POST",
        headers,
      },
      (res) => {
        res.setEncoding("utf8");
        let raw = "";
        res.on("data", (chunk: string) => {
          raw += chunk;
        });
        res.on("end", () => {
          let json: Record<string, unknown> | null = null;
          try {
            const parsed = raw.length ? JSON.parse(raw) : null;
            json =
              parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
          } catch {
            json = null;
          }
          finish({ statusCode: res.statusCode ?? 0, json });
        });
      },
    );
    req.on("error", (error: NodeJS.ErrnoException) => {
      if (!settled) {
        settled = true;
        reject(error);
      }
    });
    if (options.chunked) {
      req.write(body.slice(0, 8));
      req.write(body.slice(8));
      if (!options.unfinished) req.end();
      return;
    }
    req.end(body);
  });
}

describe("advertised addresses", () => {
  test.skipIf(!CAN_LISTEN_LOCALHOST)("a loopback bind advertises only loopback", async () => {
    // The banner is how an operator decides whether this port needs a tunnel or
    // a firewall rule. Listing LAN and tailnet addresses for a service bound to
    // 127.0.0.1 tells them it is exposed when it is not.
    const lines: string[] = [];
    const server = await createRemoteServer(
      {
        host: "127.0.0.1",
        port: 0,
        token: "secret",
        logger: (message: string) => lines.push(message),
      },
      {
        runBrowser: async () => ({
          answerText: "",
          answerMarkdown: "",
          tookMs: 0,
          answerTokens: 0,
          answerChars: 0,
        }),
      },
    );
    const banner = lines.join("\n");
    expect(banner).toContain("127.0.0.1");
    expect(banner).not.toMatch(/\b10\.\d+\.\d+\.\d+\b/);
    expect(banner).not.toMatch(/\b100\.\d+\.\d+\.\d+\b/);
    expect(banner).not.toMatch(/\b192\.168\.\d+\.\d+\b/);
    await server.close();
  });
});

async function httpStatus({
  port,
  method,
  path,
  authorization,
}: {
  port: number;
  method: "GET" | "POST";
  path: string;
  authorization?: string;
}): Promise<number> {
  return await new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path,
        method,
        headers: authorization === undefined ? undefined : { authorization },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve(res.statusCode ?? 0));
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe("bearer token check", () => {
  // "secret" is 6 chars; every wrong value below is the same length as the real header
  // ("Bearer secret"), so only a content comparison can reject it.
  const sameLengthWrong = ["Bearer secreT", "Bearer Secret", "Bearer secrex", "bearer secret"];
  const routes = [
    { method: "GET", path: "/health" },
    { method: "GET", path: "/runs/run-id/artifacts/artifact-id" },
    { method: "POST", path: "/runs" },
  ] as const;

  test.skipIf(!CAN_LISTEN_LOCALHOST)(
    "rejects same-length wrong, short, long and missing tokens on every authenticated route",
    async () => {
      const server = await createRemoteServer(
        { host: "127.0.0.1", port: 0, token: "secret", logger: () => {} },
        { runBrowser: vi.fn() as unknown as typeof runBrowserMode },
      );
      try {
        for (const route of routes) {
          for (const authorization of [
            ...sameLengthWrong,
            "Bearer secre",
            "Bearer secretX",
            "Bearer ",
            "",
            undefined,
          ]) {
            expect(
              await httpStatus({ port: server.port, ...route, authorization }),
              `${route.method} ${route.path} with ${JSON.stringify(authorization)}`,
            ).toBe(401);
          }
        }
        // The correct token is still accepted (anything but 401 means auth passed).
        expect(
          await httpStatus({
            port: server.port,
            method: "GET",
            path: "/health",
            authorization: "Bearer secret",
          }),
        ).toBe(200);
        for (const route of routes.slice(1)) {
          expect(
            await httpStatus({ port: server.port, ...route, authorization: "Bearer secret" }),
          ).not.toBe(401);
        }
      } finally {
        await server.close();
      }
    },
  );
});

describe("isAuthorizedBearer", () => {
  test("accepts only the exact bearer header", () => {
    expect(isAuthorizedBearer("Bearer secret", "secret")).toBe(true);
    expect(isAuthorizedBearer("Bearer secreT", "secret")).toBe(false);
    expect(isAuthorizedBearer("Bearer secre", "secret")).toBe(false);
    expect(isAuthorizedBearer("Bearer secretX", "secret")).toBe(false);
    expect(isAuthorizedBearer("", "secret")).toBe(false);
    expect(isAuthorizedBearer(undefined, "secret")).toBe(false);
    expect(isAuthorizedBearer("Bearer ", "")).toBe(true);
  });

  test("distinguishes lone surrogates (UTF-16LE, not UTF-8)", () => {
    // UTF-8 encodes both lone surrogates as U+FFFD (EF BF BD), so a UTF-8 buffer compare
    // would treat these two different tokens as equal. UTF-16LE keeps them distinct.
    expect(isAuthorizedBearer("Bearer \ud800", "\ud801")).toBe(false);
    expect(isAuthorizedBearer("Bearer \ud800", "\ud800")).toBe(true);
    expect(Buffer.from("\ud800").equals(Buffer.from("\ud801"))).toBe(true); // the UTF-8 trap
  });
});
