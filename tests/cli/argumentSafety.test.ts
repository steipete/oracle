import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, onTestFinished, test } from "vitest";

const run = promisify(execFile);

async function fixture() {
  const home = await mkdtemp(path.join(os.tmpdir(), "oracle-args-"));
  onTestFinished(() => rm(home, { recursive: true, force: true }));
  const sessions = path.join(home, "sessions");
  const ids = ["first", "second"];
  for (const id of ids) {
    const dir = path.join(sessions, id);
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "meta.json"), JSON.stringify({ id, status: "completed" }));
    await writeFile(path.join(dir, "output.log"), id);
  }
  const trace = path.join(home, "trace.json");
  const cli = (args: string[], bin = "oracle-cli") =>
    run(process.execPath, [path.resolve("dist/bin", bin + ".js"), ...args], {
      cwd: home,
      env: { HOME: home, ORACLE_HOME_DIR: home, ORACLE_PERF_TRACE: trace },
      timeout: 10_000,
    });
  const unchanged = async () => {
    expect(await readdir(home)).toEqual(["sessions"]);
    expect((await readdir(sessions)).sort()).toEqual(ids);
    for (const id of ids) {
      expect(await readFile(path.join(sessions, id, "meta.json"), "utf8")).toEqual(
        JSON.stringify({ id, status: "completed" }),
      );
      expect(await readFile(path.join(sessions, id, "output.log"), "utf8")).toEqual(id);
    }
  };
  return { cli, unchanged };
}

for (const command of ["status", "session"]) {
  test.each([
    { args: ["--clear", "--all", "--model", "--help"], error: undefined },
    { args: ["--clear", "--all", "--model", "-h"], error: undefined },
    { args: ["", "--clear", "--all"], error: "id" },
    { args: ["--clear", "--all", "--model", "--json"], error: "--model" },
    { args: ["--clear", "--all", "--model", "-v"], error: "--model" },
    { args: ["--clear", "--all", "--model", "--jsn=one\ntwo"], error: "--model" },
    { args: ["--clear", "--all", "--model", "--verbose_render"], error: "cannot filter" },
    { args: ["--clean", "--all", "-m", "fixture-model"], error: "cannot filter" },
  ])(
    `${command} preserves every session for $args`,
    async ({ args, error }) => {
      const { cli, unchanged } = await fixture();
      const result = cli([command, ...args]);
      if (!error) {
        expect((await result).stdout).toContain(`Usage: oracle ${command} `);
      } else {
        await expect(result).rejects.toMatchObject({
          code: 1,
          stderr: expect.stringContaining(error),
        });
      }
      await unchanged();
    },
    15_000,
  );
}

test("help wins over a missing prompt before preview or tracing", async () => {
  const { cli, unchanged } = await fixture();
  const { stdout } = await cli(["--dry-run", "--prompt", "--help"]);
  expect(stdout).toContain("Usage: oracle ");
  expect(stdout).not.toMatch(/\[(preview|dry-run)\]/);
  await unchanged();
}, 15_000);

test("an empty model cannot select the default provider", async () => {
  const { cli, unchanged } = await fixture();
  await expect(cli(["--dry-run", "--prompt", "test", "--model", ""])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--model"),
  });
  await unchanged();
}, 15_000);

test.each([
  { bin: "oracle-mcp", args: ["--help"] },
  { bin: "oracle-mcp", args: ["-h"] },
  { bin: "../src/mcp/server", args: ["--help"] },
  { bin: "oracle-cli", args: ["oracle-mcp", "-h"] },
])(
  "$bin $args exits with stdin still open",
  async ({ bin, args }) => {
    const { cli, unchanged } = await fixture();
    expect((await cli(args, bin)).stdout).toContain("oracle-mcp");
    await unchanged();
  },
  15_000,
);

test("nested help and invalid config paths exit before reading a connection", async () => {
  const { cli, unchanged } = await fixture();
  for (const args of [
    ["help", "bridge", "client"],
    ["bridge", "client", "--config", "-h"],
  ]) {
    expect((await cli(args)).stdout).toContain("Usage: oracle bridge client");
  }
  await expect(
    cli(["bridge", "client", "--config=", "--connect", "missing.json"]),
  ).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--config needs a value"),
  });
  await unchanged();
}, 30_000);

test.each(["oracle-mcp", "status", "session", "--help"])(
  "%s after -- remains a literal prompt",
  async (literal) => {
    const { cli } = await fixture();
    const { stdout } = await cli(["--engine", "api", "--dry-run", "json", "--", literal]);
    expect(JSON.parse(stdout).prompt).toContain(literal);
  },
  15_000,
);

test.each(["- list the bugs", "- milk\n- eggs", "-foo bar", "-h text", "-h=text"])(
  "preserves a separate dash-leading prompt %j",
  async (prompt) => {
    const { cli } = await fixture();
    const { stdout } = await cli(["--engine", "api", "--dry-run", "json", "--prompt", prompt]);
    expect(JSON.parse(stdout).prompt).toBe(prompt);
  },
  15_000,
);

test("a missing value cannot expose a cleanup command after --", async () => {
  const { cli, unchanged } = await fixture();
  await expect(cli(["--prompt", "--", "session", "--clear", "--all"])).rejects.toMatchObject({
    code: 1,
    stderr: expect.stringContaining("--prompt needs a value"),
  });
  await unchanged();
}, 15_000);
