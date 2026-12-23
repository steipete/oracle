import { ADAPTIVE_CLAUDE_MODELS } from "./config.js";
import type { ClientLike, ModelName, OracleRequestBody, OracleResponse } from "./types.js";

const DEFAULT_CLAUDE_ENDPOINT = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";

function callClaude(
  apiKey: string,
  model: string,
  body: OracleRequestBody,
  endpoint?: string,
): Promise<Response> {
  const first = body.input?.[0]?.content?.[0];
  const url = endpoint?.trim() || DEFAULT_CLAUDE_ENDPOINT;
  const payload: Record<string, unknown> = {
    model,
    max_tokens: body.max_output_tokens ?? 2048,
    messages: [{ role: "user", content: first?.type === "input_text" ? (first.text ?? "") : "" }],
    stream: false,
  };
  if (body.instructions) payload.system = body.instructions;
  if (Object.hasOwn(ADAPTIVE_CLAUDE_MODELS, model)) {
    payload.thinking = { type: "adaptive" };
    if (body.reasoning?.effort) payload.output_config = { effort: body.reasoning.effort };
  }

  return fetch(url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-api-key": apiKey,
      "anthropic-version": ANTHROPIC_VERSION,
    },
    body: JSON.stringify(payload),
  });
}

export function claudeLimitReason(reason: string | null | undefined): string | undefined {
  if (reason === "max_tokens") {
    return "Claude reached max_tokens. Raise --max-output or lower --reasoning-effort.";
  }
  if (reason === "model_context_window_exceeded") {
    return "Claude reached the context window limit. Reduce the prompt or attached files.";
  }
  if (reason === "length") return "Claude reached the output or context limit.";
  return undefined;
}

async function parseClaudeResponse(raw: Response): Promise<OracleResponse> {
  const body = await raw.text();
  if (!body.trim()) {
    throw new Error(
      `Claude request failed (${raw.status} ${raw.statusText || "unknown status"}): empty response`,
    );
  }
  let json: {
    id?: string;
    stop_reason?: string;
    content?: Array<{ type?: string; text?: string }>;
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
      cache_creation_input_tokens?: number;
      cache_creation?: { ephemeral_1h_input_tokens?: number; ephemeral_5m_input_tokens?: number };
    };
    error?: { message?: string };
  };
  try {
    json = JSON.parse(body) as typeof json;
  } catch (error) {
    const snippet = body.slice(0, 160).replace(/\s+/g, " ").trim();
    throw new Error(
      `Claude request failed (${raw.status} ${raw.statusText || "unknown status"}): invalid JSON response${
        snippet ? `: ${snippet}` : ""
      }`,
      { cause: error },
    );
  }
  if (json.error) {
    throw new Error(json.error.message || "Claude request failed");
  }
  const outputText =
    json.content
      ?.filter((part) => !part.type || part.type === "text")
      .map((part) => part.text ?? "")
      .filter(Boolean)
      .join("") ?? "";
  const limit = claudeLimitReason(json.stop_reason);
  // Messages reports uncached input separately. Oracle's input total includes the cache.
  const cached = json.usage?.cache_read_input_tokens ?? 0;
  const hourWrites = json.usage?.cache_creation?.ephemeral_1h_input_tokens ?? 0;
  const writes =
    json.usage?.cache_creation_input_tokens ??
    (json.usage?.cache_creation?.ephemeral_5m_input_tokens ?? 0) + hourWrites;
  const input = (json.usage?.input_tokens ?? 0) + cached + writes;
  const output = json.usage?.output_tokens ?? 0;
  return {
    id: json.id ?? `claude-${Date.now()}`,
    status: limit ? "incomplete" : "completed",
    ...(limit && { incomplete_details: { reason: limit } }),
    output_text: [outputText],
    output: [{ type: "text", text: outputText }],
    usage: json.usage && {
      input_tokens: input,
      input_tokens_details: {
        cached_tokens: cached,
        cache_write_tokens: writes,
        cache_write_1h_tokens: hourWrites,
      },
      output_tokens: output,
      total_tokens: input + output,
    },
  };
}

export function createClaudeClient(
  apiKey: string,
  modelName: ModelName,
  resolvedModelId?: string,
  baseUrl?: string,
): ClientLike {
  const modelId = resolveClaudeModelId(resolvedModelId ?? modelName);

  const create = async (body: OracleRequestBody) =>
    parseClaudeResponse(await callClaude(apiKey, modelId, body, baseUrl));

  return {
    responses: {
      create,
      async stream(body) {
        // The Messages request is buffered. Expose the same result to both stream consumers.
        const response = await create(body);
        return {
          async *[Symbol.asyncIterator]() {
            const text = response.output_text?.[0];
            if (text) yield { type: "response.output_text.delta", delta: text };
          },
          finalResponse: async () => response,
        };
      },
      retrieve: async (id) => ({
        id,
        status: "error",
        error: { message: "Retrieve by ID not supported for Claude API yet." },
      }),
    },
  };
}

export function resolveClaudeModelId(modelName: string): string {
  if (modelName === "claude-4.6-sonnet") {
    return "claude-sonnet-4-6";
  }
  if (modelName === "claude-4.5-sonnet" || modelName === "claude-sonnet-4-5-20250929") {
    return "claude-sonnet-4-5";
  }
  if (modelName === "claude-4.1-opus" || modelName === "claude-opus-4-1-20240808") {
    return "claude-opus-4-1";
  }
  return modelName;
}
