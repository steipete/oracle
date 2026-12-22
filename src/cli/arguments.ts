import type { Command, Option } from "commander";

// Only opt in flags with documented empty-string clearing semantics. Oracle has none.
const allowEmpty = new Set<string>();

function findOption(command: Command, flag: string): Option | undefined {
  for (let current: Command | null = command; current; current = current.parent) {
    const option = current.options.find((item) => item.long === flag || item.short === flag);
    if (option) return option;
  }
}

function isFlag(value: string): boolean {
  return value.length > 1 && value.startsWith("-");
}

function readFlag(command: Command, arg: string) {
  if (arg === "--help" || arg === "-h") return "help";
  if (arg.startsWith("--")) {
    const equals = arg.indexOf("=");
    const flag = equals < 0 ? arg : arg.slice(0, equals);
    return {
      option: findOption(command, flag),
      value: equals < 0 ? undefined : arg.slice(equals + 1),
    };
  }
  // A group of short flags may end with an attached value, as in -vptext.
  for (let i = 1; i < arg.length; i++) {
    if (arg[i] === "h") return "help";
    const option = findOption(command, `-${arg[i]}`);
    if (!option) break;
    if (option.required || option.optional) {
      return { option, value: i + 1 < arg.length ? arg.slice(i + 1).replace(/^=/, "") : undefined };
    }
  }
}

function valueError(option: Option, value: string | undefined): string | undefined {
  const flag = option.long ?? option.short;
  if (value?.trim() || (value === "" && flag && allowEmpty.has(flag))) return;
  return `${flag} needs a value. Supply non-blank text. Use ${flag}=value for a value starting with a dash or put a positional argument after --.`;
}

// Commander consumes even another flag as a required value. Resolve help and
// check the original token boundaries before any parsers, defaults or actions run.
export function inspectArguments(root: Command, args: string[]) {
  let command = root;
  let help = false;
  let helpCommand = false;
  let error: string | undefined;
  let positional = 0;
  let literal = false;
  let variadic: Option | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (!literal && isFlag(arg)) {
      variadic = undefined;
      const flag = readFlag(command, arg);
      if (flag === "help") {
        help = true;
        continue;
      }
      const option = flag?.option;
      if (!option?.required && !option?.optional) continue;
      if (flag?.value !== undefined) {
        error ??= valueError(option, flag.value);
      } else if (i + 1 < args.length && !isFlag(args[i + 1])) {
        const value = args[++i];
        error ??= valueError(option, value);
        if (option.variadic) variadic = option;
      } else if (option.required) {
        error ??= valueError(option, undefined);
      }
      continue;
    }
    if (!literal && variadic) {
      error ??= valueError(variadic, arg);
      continue;
    }
    if (positional === 0) {
      if (!literal && arg === "help" && (command === root || command.commands.length)) {
        helpCommand = true;
        continue;
      }
      const child = command.commands.find(
        (cmd) => cmd.name() === arg || cmd.aliases().includes(arg),
      );
      if (child && literal && !command.registeredArguments.length) {
        error ??= "Place the subcommand before --.";
      }
      if (child && !literal) {
        command = child;
        continue;
      }
    }
    const target = command.registeredArguments[positional++];
    if (helpCommand) error ??= "Unknown help topic. Use --help to list commands.";
    if (!arg.trim()) {
      const hint = target?.required ? "Supply a value." : "Supply a value or omit this argument.";
      error ??= `${target?.name() ?? "argument"} needs a non-blank value. ${hint}`;
    }
  }
  if (help || (helpCommand && !error)) return { help: command };
  return { error };
}

export function handleHelpOrError(program: Command, args: string[]): boolean {
  const { help, error } = inspectArguments(program, args);
  if (help) {
    const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
    if (flags.includes("--verbose") || flags.includes("-v")) {
      program.setOptionValue("verbose", true);
    }
    help.outputHelp();
    return true;
  }
  if (error) program.error(`error: ${error}`);
  return false;
}
