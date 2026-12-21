import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { runConsultTool } from "../../src/mcp/tools/consult.js";

test("CLI validates the explicit Gemini transport before submitting", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "oracle-gemini-transport-"));
  try {
    const cli = (...args: string[]) =>
      promisify(execFile)(
        process.execPath,
        ["--import", "tsx", "bin/oracle-cli.ts", "--prompt", "synthetic prompt", ...args],
        {
          env: { ...process.env, ORACLE_HOME_DIR: home, ORACLE_NOTIFY: "0" },
          timeout: 30_000,
        },
      );
    await expect(
      cli("--engine", "api", "--model", "gemini-3.1-pro", "--gemini-browser-mode", "dom"),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("requires --engine browser") });
    await expect(
      cli("--engine", "browser", "--model", "gemini-3.1-pro", "--gemini-browser-mode", "invalid"),
    ).rejects.toMatchObject({ stderr: expect.stringContaining("Allowed choices") });
    const result = await cli(
      "--engine",
      "browser",
      "--model",
      "gemini-3.1-pro",
      "--gemini-browser-mode",
      "dom",
      "--dry-run",
      "json",
    );
    expect(result.stdout).toContain("gemini-3.1-pro");

    const model = "gemini-3-deep-think";
    await expect(
      cli("--engine", "api", "--model", model, "--dry-run", "json"),
    ).rejects.toMatchObject({
      stderr: expect.stringContaining("Deep Think is browser-only"),
    });
    const preview = await cli(
      "--engine",
      "browser",
      "--model",
      model,
      "--gemini-browser-mode",
      "dom",
      "--dry-run",
      "json",
    );
    expect(preview.stdout).toContain('"model": "gemini-3-pro-deep-think"');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 90_000);

test.each(["gemini-3-deep-think", "gemini-3-pro-deep-think"])(
  "MCP previews %s only on the browser engine",
  async (model) => {
    const input = { prompt: "synthetic prompt", model, dryRun: true };
    const context = { log: async () => undefined };
    for (const options of [{ engine: "api" }, { engine: "browser", models: ["gemini-3.1-pro"] }]) {
      const rejected = await runConsultTool({ ...input, ...options }, context);
      expect(rejected.isError).toBe(true);
      expect(rejected.content[0]).toMatchObject({
        text: expect.stringContaining("Deep Think is browser-only"),
      });
    }
    const preview = await runConsultTool({ ...input, engine: "browser" }, context);
    expect(preview.structuredContent).toMatchObject({
      status: "dry-run",
      resolved: { resolvedEngine: "browser", model: "gemini-3-pro-deep-think" },
    });
  },
);
