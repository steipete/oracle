import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { expect, test } from "vitest";
import { DEFAULT_MODEL } from "../../src/oracle/config.js";

test("CLI preserves model and engine precedence with a browser-only default", async () => {
  const home = await mkdtemp(path.join(os.tmpdir(), "oracle-default-model-"));
  const env = {
    ...process.env,
    ORACLE_HOME_DIR: home,
    ORACLE_NOTIFY: "0",
    OPENAI_API_KEY: "",
    OPENROUTER_API_KEY: "",
    AZURE_OPENAI_ENDPOINT: "",
    ORACLE_ENGINE: "",
  };
  const cli = (...args: string[]) =>
    promisify(execFile)(
      process.execPath,
      [
        "--import",
        import.meta.resolve("tsx"),
        path.resolve("bin/oracle-cli.ts"),
        "--prompt",
        "Synthetic default regression",
        "--dry-run",
        "json",
        ...args,
      ],
      { env, timeout: 30_000, cwd: home },
    );
  try {
    expect((await cli("--engine", "browser")).stdout).toContain('"model": "gpt-6-pro"');
    expect((await cli()).stdout).toContain('"model": "gpt-6-pro"');
    expect(JSON.parse((await cli("--engine", "api")).stdout)).toMatchObject({
      engine: "api",
      model: DEFAULT_MODEL,
    });
    const deepThink = ["--model", "gemini-3-deep-think"];
    const preview = await cli(
      "--engine",
      "browser",
      ...deepThink,
      "--gemini-browser-mode",
      "dom",
      "--no-gemini-fallback",
    );
    expect(preview.stdout).toContain('"model": "gemini-3-pro-deep-think"');
    await expect(cli("--engine", "api", ...deepThink)).rejects.toThrow(
      /Deep Think is browser-only/,
    );
    await writeFile(path.join(home, "config.json"), JSON.stringify({ model: "gpt-5.6-sol" }));
    expect((await cli("--engine", "browser")).stdout).toContain('"model": "gpt-5.6-sol"');
    expect((await cli("--engine", "browser", "--model", "gpt-5.5-pro")).stdout).toContain(
      '"model": "gpt-5.5-pro"',
    );
    await writeFile(
      path.join(home, "config.json"),
      JSON.stringify({ browser: { modelStrategy: "current", thinkingTime: "standard" } }),
    );
    const current = (await cli("--engine", "browser")).stdout;
    expect(current).toContain('"model": "gpt-6-pro"');
  } finally {
    await rm(home, { recursive: true, force: true });
  }
}, 90_000);
