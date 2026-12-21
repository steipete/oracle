import { registeredTool } from "./registeredTool.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionMetadata, StoredRunOptions } from "../../src/sessionManager.js";

const listSessions = vi.fn(async () => [] as SessionMetadata[]);
const filterSessions = vi.fn(
  (_metas: SessionMetadata[], _opts: { hours?: number; includeAll?: boolean; limit?: number }) => ({
    entries: [] as SessionMetadata[],
    truncated: false,
    total: 0,
  }),
);
const readSession = vi.fn(async (_id: string) => null as SessionMetadata | null);
const readLog = vi.fn(async (_id: string) => "");
const readRequest = vi.fn(async (_id: string) => null as StoredRunOptions | null);

vi.mock("../../src/sessionStore.js", async () => {
  const original = await vi.importActual<typeof import("../../src/sessionStore.js")>(
    "../../src/sessionStore.js",
  );
  return {
    ...original,
    sessionStore: {
      ...original.sessionStore,
      listSessions,
      filterSessions,
      readSession,
      readLog,
      readRequest,
    },
  };
});

const { registerSessionsTool } = await import("../../src/mcp/tools/sessions.ts");

describe("sessions MCP tool", () => {
  const { call: handler } = registeredTool(registerSessionsTool);
  beforeEach(() => {
    listSessions.mockReset();
    filterSessions.mockReset();
    readSession.mockReset();
    readLog.mockReset();
    readRequest.mockReset();
  });

  it("lists sessions with defaults when no id provided", async () => {
    const meta: SessionMetadata = {
      id: "s1",
      createdAt: "2025-11-21T00:00:00Z",
      status: "completed",
      cwd: "/tmp",
      model: "gpt-5.1",
      mode: "api",
      options: { prompt: "p", file: [], model: "gpt-5.1" },
    };
    listSessions.mockResolvedValue([meta]);
    filterSessions.mockReturnValue({ entries: [meta], truncated: false, total: 1 });

    const result = (await handler({})) as {
      structuredContent: { entries: SessionMetadata[]; total: number; truncated: boolean };
    };
    expect(listSessions).toHaveBeenCalledTimes(1);
    expect(filterSessions).toHaveBeenCalledWith([meta], {
      hours: 24,
      includeAll: false,
      limit: 100,
    });
    expect(result.structuredContent).toEqual({
      entries: [
        {
          id: meta.id,
          createdAt: meta.createdAt,
          status: meta.status,
          model: meta.model,
          mode: meta.mode,
        },
      ],
      total: 1,
      truncated: false,
    });
  });

  it("throws when id is missing", async () => {
    readSession.mockResolvedValue(null);
    await expect(handler({ id: "missing" })).rejects.toThrow('Session "missing" not found.');
    expect(readSession).toHaveBeenCalledWith("missing");
  });

  it("returns summary entry when id is found and detail=false", async () => {
    const meta: SessionMetadata = {
      id: "s2",
      createdAt: "2025-11-21T00:00:00Z",
      status: "running",
      cwd: "/tmp",
      model: "gpt-5.2-pro",
      mode: "api",
      options: { prompt: "p", file: [], model: "gpt-5.2-pro" },
    };
    readSession.mockResolvedValue(meta);
    const result = (await handler({ id: "s2" })) as {
      structuredContent: { entries: SessionMetadata[] };
    };
    expect(readSession).toHaveBeenCalledExactlyOnceWith("s2");
    expect(readLog).not.toHaveBeenCalled();
    expect(readRequest).not.toHaveBeenCalled();
    expect(result.structuredContent.entries[0]).toEqual(
      expect.objectContaining({ id: "s2", status: "running", model: "gpt-5.2-pro", mode: "api" }),
    );
  });

  it("returns metadata/log/request when detail=true", async () => {
    const meta: SessionMetadata = {
      id: "detail",
      createdAt: "2025-11-21T00:00:00Z",
      status: "completed",
      cwd: "/tmp",
      model: "gpt-5.1",
      mode: "api",
      options: { prompt: "p", file: [], model: "gpt-5.1" },
    };
    readSession.mockResolvedValue(meta);
    readLog.mockResolvedValue("hello log");
    readRequest.mockResolvedValue({ prompt: "hi" } as StoredRunOptions);

    const result = (await handler({ id: "detail", detail: true })) as {
      structuredContent: {
        session: { metadata: SessionMetadata; log: string; request?: StoredRunOptions };
      };
    };

    expect(readSession).toHaveBeenCalledWith("detail");
    expect(readLog).toHaveBeenCalledWith("detail");
    expect(readRequest).toHaveBeenCalledWith("detail");
    expect(result.structuredContent.session.metadata.id).toBe("detail");
    expect(result.structuredContent.session.log).toContain("hello log");
    expect(result.structuredContent.session.request).toEqual(
      expect.objectContaining({ prompt: "hi" }),
    );
  });
});
