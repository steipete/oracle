import type { Command, Option } from "commander";

// Only opt in flags with documented empty-string clearing semantics. Oracle has none.
const allowEmpty = new Set<string>();

function findOption(command: Command, flag: string): Option | undefined {
  for (let current: Command | null = command; current; current = current.parent) {
    const option = current.options.find((item) => item.long === flag || item.short === flag);
    if (option) return option;
  }
}

function hasDashPrefix(value: string): boolean {
  return value.length > 1 && value.startsWith("-");
}

function isSeparateValue(command: Command, token: string | undefined): boolean {
  if (token === undefined || token === "--" || token === "-h") return false;
  if (!hasDashPrefix(token)) return true;
  const [name] = token.split("=", 1);
  return !/^--[A-Za-z][A-Za-z0-9-]*$/.test(name) && !findOption(command, name);
}

function attachValue(flag: string, value: string): string {
  return flag.startsWith("--") ? `${flag}=${value}` : flag + value;
}

function readFlag(command: Command, arg: string) {
  if (arg === "--help" || arg === "-h") return "help";
  if (arg.startsWith("-h=")) return;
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
  return `${flag} needs a value. Supply non-blank text. Use ${flag}=value to pass a literal flag or put a positional argument after --.`;
}

// Commander consumes even another flag as a required value. Resolve help and
// check the original token boundaries before any parsers, defaults or actions run.
export function inspectArguments(root: Command, args: string[]) {
  const argv: string[] = [];
  let command = root;
  let help = false;
  let helpCommand = false;
  let error: string | undefined;
  let positional = 0;
  let literal = false;
  let variadic: Option | undefined;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (!literal && variadic && isSeparateValue(command, arg)) {
      error ??= valueError(variadic, arg);
      // An attached value ends Commander's variadic group, so repeat its flag.
      argv.push(attachValue(variadic.long ?? variadic.short!, arg));
      continue;
    }
    argv.push(arg);
    if (!literal && arg === "--") {
      literal = true;
      continue;
    }
    if (!literal && hasDashPrefix(arg)) {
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
      } else if (isSeparateValue(command, args[i + 1])) {
        const value = args[++i];
        error ??= valueError(option, value);
        if (hasDashPrefix(value)) {
          // Bind the value before Commander can take e.g. "-p 2222" for a global prompt.
          argv[argv.length - 1] = attachValue(arg, value);
        } else {
          argv.push(value);
        }
        if (option.variadic) variadic = option;
      } else if (option.required) {
        error ??= valueError(option, undefined);
      }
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
  return { error, argv };
}

export function prepareArguments(program: Command, args: string[]): string[] | undefined {
  const { help, error, argv } = inspectArguments(program, args);
  if (help) {
    const flags = args.includes("--") ? args.slice(0, args.indexOf("--")) : args;
    if (flags.includes("--verbose") || flags.includes("-v")) {
      program.setOptionValue("verbose", true);
    }
    help.outputHelp();
    return;
  }
  if (error) program.error(`error: ${error}`);
  return argv;
}
