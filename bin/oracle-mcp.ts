#!/usr/bin/env node
import { runMcpCli } from "../src/cli/mcpCommand.js";

runMcpCli().catch((error) => {
  console.error("oracle-mcp exited with an error:", error);
  process.exitCode = 1;
});
