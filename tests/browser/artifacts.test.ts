import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  appendArtifacts,
  resolveSessionArtifactsDir,
  saveBrowserTranscriptArtifact,
  saveDeepResearchReportArtifact,
  isZipArtifact,
  validateArtifactFile,
  validateZipBuffer,
  writeBinaryBrowserArtifact,
  __test__,
} from "../../src/browser/artifacts.js";
import { createStoredZip } from "../../src/browser/zipBundle.js";
import { setOracleHomeDirOverrideForTest } from "../../src/oracleHome.js";

describe("browser session artifacts", () => {
  let tmpHome: string;
  beforeEach(async () => {
    tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-artifacts-"));
    setOracleHomeDirOverrideForTest(tmpHome);
  });
  afterEach(async () => {
    setOracleHomeDirOverrideForTest(null);
    await fs.rm(tmpHome, { recursive: true, force: true });
  });

  test("writes Deep Research reports into the session artifacts directory", async () => {
    const artifact = await saveDeepResearchReportArtifact({
      sessionId: "steam-export-audit",
      reportMarkdown:
        "CHECK_DEEP_OK This completed report includes enough content to be saved.\nhttps://example.com/source",
      conversationUrl: "https://chatgpt.com/c/abc",
    });

    expect(artifact).toMatchObject({
      kind: "deep-research-report",
      label: "Deep Research report",
      mimeType: "text/markdown",
      sourceUrl: "https://chatgpt.com/c/abc",
    });
    expect(artifact?.path).toBe(
      path.join(tmpHome, "sessions", "steam-export-audit", "artifacts", "deep-research-report.md"),
    );
    await expect(fs.readFile(artifact!.path, "utf8")).resolves.toContain("CHECK_DEEP_OK");
  });

  test("does not save tool-call placeholders as Deep Research reports", async () => {
    await expect(
      saveDeepResearchReportArtifact({
        sessionId: "tool-placeholder",
        reportMarkdown: "Called tool",
      }),
    ).resolves.toBeNull();
  });

  test("does not save Deep Research planning panels as reports", async () => {
    await expect(
      saveDeepResearchReportArtifact({
        sessionId: "planning-placeholder",
        reportMarkdown:
          "project root-cause analysis\nUpdate\nInspect the adapter.\nDetermining steps for creating a report...\nStop research",
      }),
    ).resolves.toBeNull();
  });

  test("writes a transcript with prompt, answer, conversation URL, and artifact references", async () => {
    const transcript = await saveBrowserTranscriptArtifact({
      sessionId: "browser-answer",
      prompt: "What changed?",
      answerMarkdown: "The patch now saves artifacts.",
      conversationUrl: "https://chatgpt.com/c/abc",
      artifacts: [
        {
          kind: "deep-research-report",
          path: "/tmp/report.md",
          label: "Deep Research report",
        },
      ],
    });

    expect(transcript?.path).toContain(resolveSessionArtifactsDir("browser-answer"));
    const saved = await fs.readFile(transcript!.path, "utf8");
    expect(saved).toContain("## Prompt");
    expect(saved).toContain("What changed?");
    expect(saved).toContain("## Answer");
    expect(saved).toContain("The patch now saves artifacts.");
    expect(saved).toContain("Conversation: https://chatgpt.com/c/abc");
    expect(saved).toContain("Deep Research report: /tmp/report.md");
  });

  test("writes binary file artifacts into the session artifacts directory", async () => {
    const artifact = await writeBinaryBrowserArtifact({
      sessionId: "browser-files",
      kind: "file",
      filename: "Build Output.zip",
      contents: Buffer.from([1, 2, 3]),
      label: "Build output",
      mimeType: "application/zip",
      sourceUrl: "sandbox:/mnt/data/Build Output.zip",
    });

    expect(artifact).toMatchObject({
      kind: "file",
      label: "Build output",
      mimeType: "application/zip",
      sourceUrl: "sandbox:/mnt/data/Build Output.zip",
      sizeBytes: 3,
      validation: { type: "zip", ok: false, error: "zip-too-small" },
      transfer: { status: "not-needed" },
      origin: { mode: "local" },
    });
    expect(artifact?.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(artifact?.path).toBe(
      path.join(tmpHome, "sessions", "browser-files", "artifacts", "build-output.zip"),
    );
    await expect(fs.readFile(artifact!.path)).resolves.toEqual(Buffer.from([1, 2, 3]));
  });

  test("reports the same ZIP metadata errors in memory and on disk", async () => {
    const empty = createStoredZip([]);
    const invalidRange = Buffer.from(empty);
    invalidRange.writeUInt32LE(1, 12);
    const localHeader = createStoredZip([{ path: "a", content: "b" }]).subarray(0, 30);
    const target = path.join(tmpHome, "archive.zip");

    for (const [contents, error] of [
      [empty, null],
      [Buffer.alloc(3), "zip-too-small"],
      [Buffer.alloc(22), "zip-magic-mismatch"],
      [localHeader, "zip-central-directory-missing"],
      [invalidRange, "zip-central-directory-out-of-range"],
      [Buffer.concat([empty, Buffer.from("extra")]), "zip-eocd-size-mismatch"],
    ] as const) {
      await fs.writeFile(target, contents);
      const expected = error ? { type: "zip", ok: false, error } : { type: "zip", ok: true };
      expect(validateZipBuffer(contents)).toEqual(expected);
      await expect(validateArtifactFile({ path: target })).resolves.toEqual(expected);
    }
  });

  test("uses absolute offsets when a maximum ZIP comment fills the tail window", async () => {
    const zip = createStoredZip([{ path: "large", content: Buffer.alloc(90_000) }]);
    zip.writeUInt16LE(0xffff, zip.length - 2);
    const contents = Buffer.concat([zip, Buffer.alloc(0xffff)]);
    const target = path.join(tmpHome, "max-comment.zip");
    await fs.writeFile(target, contents);
    const expected = { type: "zip", ok: true };
    expect(validateZipBuffer(contents)).toEqual(expected);
    await expect(validateArtifactFile({ path: target })).resolves.toEqual(expected);
  });

  test("does not classify gzip archives as ZIP files", () => {
    expect(isZipArtifact("source.tar.gz", "application/gzip")).toBe(false);
    expect(isZipArtifact("source.gz", "application/x-gzip")).toBe(false);
    expect(isZipArtifact("source.zip", "application/octet-stream")).toBe(true);
    expect(isZipArtifact("source.bin", "application/zip")).toBe(true);
    expect(isZipArtifact("source.bin", "application/example+zip")).toBe(true);
  });

  test("dedupes artifact lists by kind and path", () => {
    const artifact = { kind: "transcript" as const, path: "/tmp/transcript.md" };
    expect(appendArtifacts([artifact], [artifact, null, undefined])).toEqual([artifact]);
  });

  test("sanitizes path segments used for session artifact paths", () => {
    expect(__test__.normalizeSessionId("../bad session")).toBe("bad-session");
  });
});
