import { Command } from "commander";
import { prepareArguments } from "./arguments.js";

export async function runMcpCli(args = process.argv.slice(2)): Promise<void> {
  const program = new Command("oracle-mcp").description(
    "Start the Oracle MCP server on stdin and stdout.",
  );
  const argv = prepareArguments(program, args);
  if (!argv) return;
  program.parse(argv, { from: "user" });
  const { startMcpServer } = await import("../mcp/server.js");
  await startMcpServer();
}
