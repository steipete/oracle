import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";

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
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 90_000);
