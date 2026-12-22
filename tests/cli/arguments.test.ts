import { Command } from "commander";
import { expect, test, vi } from "vitest";
import { inspectArguments } from "../../src/cli/arguments.js";

// Capture the real registry without dispatching actions or loading user config.
async function registry() {
  const argv = process.argv;
  const parse = vi.spyOn(Command.prototype, "parseAsync").mockImplementation(async function (
    this: Command,
  ) {
    return this;
  });
  try {
    process.argv = ["node", "oracle"];
    await import("../../bin/oracle-cli.js");
    return parse.mock.contexts[0] as Command;
  } finally {
    process.argv = argv;
    parse.mockRestore();
  }
}

const program = await registry();

function checkCommand(command: Command, path: string[], inherited: string[] = []) {
  const flags = new Set(inherited);
  for (const option of command.options) {
    if (option.long) flags.add(option.long);
    if (option.short) flags.add(option.short);
  }
  const inspect = (...args: string[]) => inspectArguments(program, [...path, ...args]);
  for (const option of command.options) {
    for (const flag of [option.long, option.short]) {
      if (!flag) continue;
      test([...path, flag].join(" "), () => {
        for (const help of ["--help", "-h"]) {
          expect(inspect(flag, help).help).toBe(command);
        }
        if (!option.required && !option.optional) return;
        const name = option.long ?? flag;
        for (const value of [
          "-1.5",
          "-1001234567",
          "- first item",
          "-foo bar",
          "-5d",
          "-h text",
          "-h=text",
        ]) {
          const result = inspect(flag, value);
          expect(result.error).toBeUndefined();
          expect(result.help).toBeUndefined();
          // Use the actual declaration without type conversions or choices.
          const probe = new Command().option(option.flags);
          probe.parseOptions(result.argv!.slice(path.length));
          expect(probe.getOptionValue(option.attributeName())).toEqual(
            option.variadic ? [value] : value,
          );
        }
        for (const other of [...flags, "--unknown-flag"]) {
          for (const token of [other, `${other}=value`]) {
            const result = inspect(flag, token);
            if (option.required) expect(result.error).toContain(name);
            // Bare --dry-run and --preview leave the next flag for Commander.
            else expect(result.argv).toEqual([...path, flag, token]);
          }
        }
        expect(inspect(`${flag}=--help`)).toMatchObject({
          argv: [...path, `${flag}=--help`],
          error: undefined,
        });
        for (const blank of ["", "  \t"]) {
          expect(inspect(flag, blank).error).toContain(name);
          expect(inspect(`${flag}=${blank}`).error).toContain(name);
          if (option.variadic) expect(inspect(flag, "one", blank).error).toContain(name);
        }
        if (option.required) {
          expect(inspect(flag).error).toContain(name);
          expect(inspect(flag, "--").error).toContain(name);
          expect(inspect(flag, "--json").error).toContain(`${name}=value`);
        } else {
          expect(inspect(flag).error).toBeUndefined();
        }
      });
    }
  }
  const preceding: string[] = [];
  for (const target of command.registeredArguments) {
    const prefix = [...preceding];
    test([...path, target.name()].join(" "), () => {
      for (const blank of ["", "  "]) {
        expect(inspect(...prefix, blank).error).toContain(target.name());
        expect(inspect(...prefix, "--", blank).error).toContain(target.name());
      }
      expect(inspect(...prefix, "target", "--help").help).toBe(command);
    });
    preceding.push("target");
  }
  for (const child of command.commands) checkCommand(child, [...path, child.name()], [...flags]);
}

checkCommand(program, []);

test("resolves nested help without parsing malformed options or treating values as commands", () => {
  const inspect = (...args: string[]) => inspectArguments(program, args);
  expect(inspect("--help", "bridge", "client", "--config").help?.name()).toBe("client");
  expect(inspect("help", "bridge", "host").help?.name()).toBe("host");
  expect(inspect("help", "unknown").error).toContain("Unknown help topic");
  expect(inspect("--prompt", "status", "--help").help).toBe(program);
  expect(inspect("--prompt=--help").help).toBeUndefined();
  expect(inspect("--prompt", "--help=text").error).toContain("--prompt");
  expect(inspect("--prompt", "--jsn").error).toContain("--prompt");
  expect(inspect("--prompt", "--verbose_render").argv).toEqual(["--prompt=--verbose_render"]);
  expect(inspect("--", "--help").help).toBeUndefined();
  expect(inspect("bridge", "--", "host").error).toContain("before --");
  expect(inspect("--file", "one", "--prompt", "-").error).toBeUndefined();
  expect(inspect("-vm", "--json").error).toContain("--model");
  expect(inspect("session", "id", "--path").error).toBeUndefined();
  expect(inspect("status", "--clear", "--all", "--path").error).toContain("--path");
});

test("a nested value cannot turn into a global flag or end a file list early", () => {
  const root = new Command().option("-p, --prompt <text>");
  const host = root.command("host").option("--extra <args>").option("--file <paths...>");
  const { argv } = inspectArguments(root, [
    "host",
    "--extra",
    "-p 2222",
    "--file",
    "-pfile",
    "-draft.txt",
    "-1.5",
    "more.txt",
  ]);
  host.action(() => {});
  root.parse(argv, { from: "user" });
  expect(root.opts()).toEqual({});
  expect(host.opts()).toEqual({
    extra: "-p 2222",
    file: ["-pfile", "-draft.txt", "-1.5", "more.txt"],
  });
});
