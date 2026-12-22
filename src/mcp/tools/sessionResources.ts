import { ResourceTemplate, type McpServer } from "@modelcontextprotocol/server";
import fs from "node:fs/promises";
import { sessionStore } from "../../sessionStore.js";

export function registerSessionResources(server: McpServer): void {
  const template = new ResourceTemplate("oracle-session://{id}/{kind}", { list: undefined });

  server.registerResource(
    "oracle-session",
    template,
    {
      title: "oracle session resources",
      description: "Read stored session metadata, log, or request payload.",
    },
    async (uri, variables) => {
      const id = Array.isArray(variables?.id) ? variables.id[0] : variables?.id;
      const kind = Array.isArray(variables?.kind) ? variables.kind[0] : variables?.kind;
      if (!id || !kind) {
        throw new Error("Missing id or kind");
      }
      let text: string;
      switch (kind) {
        case "metadata": {
          const metadata = await sessionStore.readSession(id);
          if (!metadata) throw new Error(`Session "${id}" not found.`);
          text = JSON.stringify(metadata, null, 2);
          break;
        }
        case "log":
          text = await sessionStore.readLog(id);
          break;
        case "request": {
          const request = await sessionStore.readRequest(id);
          text = request
            ? JSON.stringify(request, null, 2)
            : await fs.readFile((await sessionStore.getPaths(id)).request, "utf8");
          break;
        }
        default:
          throw new Error(`Unsupported resource kind: ${kind}`);
      }
      return { contents: [{ uri: uri.href, text }] };
    },
  );
}
