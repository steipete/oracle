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

function checkCommand(command: Command, path: string[]) {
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
        for (const blank of ["", "  \t"]) {
          expect(inspect(flag, blank).error).toContain(name);
          expect(inspect(`${flag}=${blank}`).error).toContain(name);
          if (option.variadic) expect(inspect(flag, "one", blank).error).toContain(name);
        }
        if (option.required) {
          expect(inspect(flag).error).toContain(name);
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
  for (const child of command.commands) checkCommand(child, [...path, child.name()]);
}

checkCommand(program, []);

test("resolves nested help without parsing malformed options or treating values as commands", () => {
  const inspect = (...args: string[]) => inspectArguments(program, args);
  expect(inspect("--help", "bridge", "client", "--config").help?.name()).toBe("client");
  expect(inspect("help", "bridge", "host").help?.name()).toBe("host");
  expect(inspect("help", "unknown").error).toContain("Unknown help topic");
  expect(inspect("--prompt", "status", "--help").help).toBe(program);
  expect(inspect("--prompt=--help").help).toBeUndefined();
  expect(inspect("--", "--help").help).toBeUndefined();
  expect(inspect("bridge", "--", "host").error).toContain("before --");
  expect(inspect("--file", "one", "--prompt", "-").error).toBeUndefined();
  expect(inspect("-vm", "--json").error).toContain("--model");
  expect(inspect("session", "id", "--path").error).toBeUndefined();
  expect(inspect("status", "--clear", "--all", "--path").error).toContain("--path");
});
