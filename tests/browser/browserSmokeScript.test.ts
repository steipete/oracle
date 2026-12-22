import { execFile } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { expect, test } from "vitest";
import { createSessionId } from "../../src/sessionManager.js";

test.skipIf(process.platform === "win32")(
  "browser smoke reattaches inside the chosen Oracle home without removing existing sessions",
  async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), "oracle-smoke-fixture-"));
    const custom = path.join(root, "tester's oracle");
    const script = path.join(root, "scripts", "browser-smoke.sh");
    const slug = "browser-reattach-smoke";
    const homes = [path.join(root, ".oracle"), custom];
    try {
      for (const home of homes) {
        const existing = path.join(home, "sessions", slug);
        await mkdir(existing, { recursive: true });
        await writeFile(path.join(existing, "meta.json"), "untouched");
      }
      await mkdir(path.dirname(script));
      await copyFile(new URL("../../scripts/browser-smoke.sh", import.meta.url), script);
      const bin = path.join(root, "dist", "bin");
      await mkdir(bin, { recursive: true });
      await writeFile(
        path.join(bin, "oracle-cli.js"),
        `
      const fs = process.getBuiltinModule("node:fs");
      const path = process.getBuiltinModule("node:path");
      const args = process.argv.slice(2);
      const id = args[0] === "session" ? args[1] : args[args.indexOf("--slug") + 1];
      const dir = path.join(process.env.ORACLE_HOME_DIR, "sessions", id);
      if(args[0] === "session") {
        fs.accessSync(path.join(dir, "meta.json"));
        console.log("Reattach succeeded; session marked completed.\\nreattach-ok");
        fs.writeFileSync("reattached",id);
      } else if (args.includes("--browser-keep-browser")) {
        fs.mkdirSync(dir);
        fs.writeFileSync(path.join(dir, "meta.json"), JSON.stringify({
          browser: {runtime:{chromePort:12345, promptSubmitted:true}}
        }));
        setTimeout(() => process.exit(1), 10000);
      } else if (id === "browser-smoke-upload") {
        console.log("- upload: smoke-attachment");
      }
    `,
      );
      await promisify(execFile)("bash", [script], {
        cwd: root,
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, ORACLE_HOME_DIR: custom },
        timeout: 15000,
      });
      const id = await readFile(path.join(root, "reattached"), "utf8");
      expect(id).toMatch(/^browser-reattach-smoke-[a-f0-9]+$/);
      expect(createSessionId("Reattach", id)).toBe(id);
      for (const home of homes) {
        const dir = path.join(home, "sessions");
        expect(await readdir(dir)).toEqual([slug]);
        expect(await readFile(path.join(dir, slug, "meta.json"), "utf8")).toBe("untouched");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  20000,
);
