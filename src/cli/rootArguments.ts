import { Command, CommanderError, Option } from "commander";

export function scopeRootArguments(program: Command, args: string[]): string[] {
  // Let Commander distinguish a subcommand from an option value or literal prompt.
  const probe = new Command()
    .enablePositionalOptions()
    .exitOverride()
    .configureOutput({ writeErr: () => undefined });
  for (const option of program.options) probe.addOption(new Option(option.flags));
  for (const command of program.commands) probe.command(command.name());
  const delimiter = args.indexOf("--");
  const prefix = delimiter < 0 ? args : args.slice(0, delimiter);
  let parsed: ReturnType<Command["parseOptions"]>;
  try {
    parsed = probe.parseOptions([...prefix, "--"]);
  } catch (error) {
    if (error instanceof CommanderError) return args; // The real parser reports invalid input.
    throw error;
  }
  // Commander still dispatches a command name after --. Bind a literal root
  // prompt explicitly so even "-- bridge host" cannot start a service.
  if (delimiter >= 0 && !parsed.operands.length && !parsed.unknown.length) {
    const literal = args[delimiter + 1];
    if (program.commands.some((cmd) => cmd.name() === literal || cmd.aliases().includes(literal))) {
      if (args.length > delimiter + 2) program.error("error: too many arguments for a prompt.");
      if (probe.opts().prompt || probe.opts().message) return prefix;
      return [...prefix, `--prompt=${literal}`];
    }
  }
  const commandIndex = prefix.length - parsed.unknown.length;
  if (parsed.operands[0] !== "session" || args[commandIndex] !== "session") return args;

  const rootPath = program.options.find((option) => option.long === "--path");
  if (!rootPath) return args;
  // Preserve root file aliases before the command, then parse --path as a session boolean.
  program.parseOptions(args.slice(0, commandIndex));
  rootPath.flags = "--path";
  rootPath.required = false;
  rootPath.variadic = false;
  rootPath.parseArg = undefined;
  return args.slice(commandIndex);
}
