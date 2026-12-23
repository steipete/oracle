import { afterEach, describe, expect, test, vi } from "vitest";
import { createClaudeClient, resolveClaudeModelId } from "../../src/oracle/claude.js";
import type { OracleRequestBody } from "../../src/oracle/types.js";

const mockBody: OracleRequestBody = {
  model: "claude-4.1-opus",
  instructions: "respond helpfully",
  input: [
    {
      role: "user",
      content: [{ type: "input_text", text: "hello" }],
    },
  ],
};

describe("claude client", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  test("resolveClaudeModelId normalizes known aliases", () => {
    expect(resolveClaudeModelId("claude-4.1-opus")).toBe("claude-opus-4-1");
    expect(resolveClaudeModelId("claude-4.6-sonnet")).toBe("claude-sonnet-4-6");
    expect(resolveClaudeModelId("claude-4.5-sonnet")).toBe("claude-sonnet-4-5");
    expect(resolveClaudeModelId("claude-something-else")).toBe("claude-something-else");
  });

  test("createClaudeClient maps text output", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      text: async () =>
        JSON.stringify({
          id: "abc",
          content: [{ text: "hi there" }],
          usage: { input_tokens: 1, output_tokens: 2 },
        }),
    });
    vi.stubGlobal("fetch", fetchMock);

    const client = createClaudeClient("sk-test", "claude-4.1-opus");
    const resp = await client.responses.create(mockBody);

    expect(fetchMock).toHaveBeenCalled();
    expect(resp.output_text?.[0]).toBe("hi there");
    expect(resp.usage?.total_tokens).toBe(3);
  });

  test("returns one buffered delta and final usage without making a second request", async () => {
    const request = vi.fn(async () =>
      Response.json({
        id: "fixture",
        content: [{ text: "one" }, { text: " two" }],
        usage: { input_tokens: 2, output_tokens: 3 },
      }),
    );
    vi.stubGlobal("fetch", request);
    const client = createClaudeClient("fixture", "claude-4.6-sonnet");
    const stream = await client.responses.stream(mockBody);
    const events = [];
    for await (const event of stream) events.push(event);
    expect(events).toEqual([{ type: "response.output_text.delta", delta: "one two" }]);
    expect(await stream.finalResponse()).toMatchObject({
      id: "fixture",
      output_text: ["one two"],
      usage: { total_tokens: 5 },
    });
    expect(request).toHaveBeenCalledTimes(1);
  });

  test.each(["claude-opus-5-6", "claude-sonnet-5-6"])(
    "marks %s incomplete when thinking exhausts the budget before the answer",
    async (model) => {
      const request = vi.fn<typeof fetch>(async () =>
        Response.json({
          stop_reason: "max_tokens",
          content: [{ type: "thinking", thinking: "", signature: "fixture" }],
          usage: { input_tokens: 15, output_tokens: 32 },
        }),
      );
      vi.stubGlobal("fetch", request);
      const result = await createClaudeClient("synthetic", model).responses.create({
        ...mockBody,
        model,
        reasoning: { effort: "xhigh" },
        max_output_tokens: 32,
      });
      expect(JSON.parse(request.mock.calls[0]![1]!.body as string)).toMatchObject({
        thinking: { type: "adaptive" },
        output_config: { effort: "xhigh" },
        max_tokens: 32,
      });
      expect(result.status).toBe("incomplete");
      expect(result.incomplete_details?.reason).toContain("--max-output");
      expect(result.usage?.output_tokens).toBe(32);
    },
  );

  test.each([
    ["max_tokens", "--max-output"],
    ["model_context_window_exceeded", "context window"],
  ])("retains partial answer text when Claude stops at %s", async (stopReason, reason) => {
    vi.stubGlobal("fetch", async () =>
      Response.json({
        stop_reason: stopReason,
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "Partial" },
        ],
      }),
    );
    const model = "claude-sonnet-5-6";
    const stream = await createClaudeClient("synthetic", model).responses.stream({
      ...mockBody,
      model,
    });
    const chunks = [];
    for await (const chunk of stream) chunks.push(chunk.delta);
    expect(chunks).toEqual(["Partial"]);
    expect(await stream.finalResponse()).toMatchObject({
      status: "incomplete",
      incomplete_details: { reason: expect.stringContaining(reason) },
      output_text: ["Partial"],
    });
  });

  test("createClaudeClient reports empty responses clearly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 529,
        statusText: "Overloaded",
        text: async () => "",
      }),
    );

    const client = createClaudeClient("sk-test", "claude-4.1-opus");
    await expect(client.responses.create(mockBody)).rejects.toThrow(
      "Claude request failed (529 Overloaded): empty response",
    );
  });

  test("createClaudeClient reports invalid JSON responses clearly", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue({
        status: 502,
        statusText: "Bad Gateway",
        text: async () => "<html>bad gateway</html>",
      }),
    );

    const client = createClaudeClient("sk-test", "claude-4.1-opus");
    await expect(client.responses.create(mockBody)).rejects.toThrow(
      "Claude request failed (502 Bad Gateway): invalid JSON response: <html>bad gateway</html>",
    );
  });
});
