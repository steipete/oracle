import type { McpServer } from "@modelcontextprotocol/server";
import type { z } from "zod";

type Handler = (input: unknown, context: unknown) => Promise<unknown>;

// Exercise the handler before transport validation strips unknown request fields.
export function registeredTool(register: (server: McpServer) => void) {
  const registrations: Array<{ inputSchema: z.ZodType; handler: Handler }> = [];
  register({
    registerTool(_name: string, definition: { inputSchema: z.ZodType }, handler: Handler) {
      registrations.push({ inputSchema: definition.inputSchema, handler });
    },
  } as unknown as McpServer);
  if (registrations.length !== 1) throw new Error("Expected exactly one registered tool");
  const { inputSchema, handler } = registrations[0];
  return {
    inputSchema,
    call: (input: unknown, signal?: AbortSignal) =>
      handler(input, { mcpReq: { log: async () => undefined, signal } }),
  };
}
