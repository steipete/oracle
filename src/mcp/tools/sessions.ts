import type { McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import { sessionStore, type SessionMetadata } from "../../sessionStore.js";
import { textContent } from "../types.js";

const sessionsInputSchema = z.object({
  id: z
    .string()
    .optional()
    .describe(
      "Session id or slug. If set, returns a single session (use detail:true to include metadata/request).",
    ),
  hours: z
    .number()
    .optional()
    .describe("Look back this many hours when listing sessions (default: 24)."),
  limit: z.number().optional().describe("Maximum sessions to return when listing (default: 100)."),
  includeAll: z
    .boolean()
    .optional()
    .describe(
      "Include sessions outside the time window when listing (mirrors `oracle status --all`).",
    ),
  detail: z
    .boolean()
    .optional()
    .describe("When id is set, include session metadata + stored request + full log text."),
});

const sessionsOutputShape = {
  entries: z
    .array(
      z.object({
        id: z.string(),
        createdAt: z.string(),
        status: z.string(),
        model: z.string().optional(),
        mode: z.string().optional(),
      }),
    )
    .optional(),
  total: z.number().optional(),
  truncated: z.boolean().optional(),
  session: z
    .object({
      metadata: z.record(z.string(), z.any()),
      log: z.string(),
      request: z.record(z.string(), z.any()).optional(),
    })
    .optional(),
} satisfies z.ZodRawShape;

export function registerSessionsTool(server: McpServer): void {
  server.registerTool(
    "sessions",
    {
      title: "List or fetch oracle sessions",
      description:
        "Inspect Oracle session history stored under `ORACLE_HOME_DIR` (shared with the CLI). List recent sessions or fetch one by id/slug (optionally including metadata + request + log).",
      inputSchema: sessionsInputSchema,
      outputSchema: z.object(sessionsOutputShape),
    },
    async (input: unknown) => {
      const {
        id,
        hours = 24,
        limit = 100,
        includeAll = false,
        detail = false,
      } = sessionsInputSchema.parse(input);

      if (!id) {
        const metas = await sessionStore.listSessions();
        const { entries, truncated, total } = sessionStore.filterSessions(metas, {
          hours,
          includeAll,
          limit,
        });
        return sessionEntries(entries, total, truncated);
      }
      const metadata = await sessionStore.readSession(id);
      if (!metadata) throw new Error(`Session "${id}" not found.`);
      if (!detail) return sessionEntries([metadata], 1, false);
      const log = await sessionStore.readLog(id);
      const request = (await sessionStore.readRequest(id)) ?? undefined;
      return {
        content: textContent(log),
        structuredContent: { session: { metadata, log, request } },
      };
    },
  );
}

function sessionEntries(sessions: SessionMetadata[], total: number, truncated: boolean) {
  const entries = sessions.map(({ id, createdAt, status, model, mode }) => ({
    id,
    createdAt,
    status,
    model,
    mode,
  }));
  return {
    content: textContent(
      entries
        .map(
          (entry) => `${entry.createdAt} | ${entry.status} | ${entry.model ?? "n/a"} | ${entry.id}`,
        )
        .join("\n"),
    ),
    structuredContent: { entries, total, truncated },
  };
}
