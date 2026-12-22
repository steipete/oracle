import { Command } from "commander";
import { handleHelpOrError } from "./arguments.js";

export async function runMcpCli(args = process.argv.slice(2)): Promise<void> {
  const program = new Command("oracle-mcp").description(
    "Start the Oracle MCP server on stdin and stdout.",
  );
  if (handleHelpOrError(program, args)) return;
  program.parse(args, { from: "user" });
  const { startMcpServer } = await import("../mcp/server.js");
  await startMcpServer();
}
