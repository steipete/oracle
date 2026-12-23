import OpenAI from "openai";
import type { ChatCompletion, ChatCompletionCreateParamsNonStreaming } from "openai/resources/chat";
import path from "node:path";
import { createRequire } from "node:module";
import type {
  ClientFactory,
  ClientLike,
  OracleRequestBody,
  OracleResponse,
  ResponseStreamLike,
} from "./types.js";
import { createGeminiClient } from "./gemini.js";
import { claudeLimitReason, createClaudeClient } from "./claude.js";
import { isOpenRouterBaseUrl } from "./modelResolver.js";
import { isCustomBaseUrl } from "./baseUrl.js";

export function buildAzureResponsesBaseUrl(endpoint: string): string {
  return `${endpoint.replace(/\/+$/, "")}/openai/v1`;
}

export function createDefaultClientFactory(): ClientFactory {
  const customFactory = loadCustomClientFactory();
  if (customFactory) return customFactory;
  return (key, options): ClientLike => {
    const openRouter = isOpenRouterBaseUrl(options?.baseUrl);
    const customProxy = isCustomBaseUrl(options?.baseUrl);

    // Gateways accept OpenAI chat completions, including for otherwise native models.
    if (!openRouter && !customProxy) {
      if (options?.model?.startsWith("gemini")) {
        return createGeminiClient(key, options.model, options.resolvedModelId);
      }
      if (options?.model?.startsWith("claude")) {
        return createClaudeClient(key, options.model, options.resolvedModelId, options.baseUrl);
      }
    }

    const httpTimeoutMs =
      typeof options?.httpTimeoutMs === "number" &&
      Number.isFinite(options.httpTimeoutMs) &&
      options.httpTimeoutMs > 0
        ? options.httpTimeoutMs
        : 20 * 60 * 1000;
    const instance = new OpenAI({
      apiKey: key,
      timeout: httpTimeoutMs,
      ...(options?.azure?.endpoint
        ? { baseURL: buildAzureResponsesBaseUrl(options.azure.endpoint) }
        : {
            baseURL: options?.baseUrl,
            defaultHeaders: openRouter ? buildOpenRouterHeaders() : undefined,
          }),
    });
    if (openRouter || customProxy) {
      return buildOpenRouterCompletionClient(instance, options?.model);
    }

    return {
      responses: {
        stream: (body: OracleRequestBody) =>
          instance.responses.stream(body) as unknown as Promise<ResponseStreamLike>,
        create: (body: OracleRequestBody) =>
          instance.responses.create(body) as unknown as Promise<OracleResponse>,
        retrieve: (id: string) =>
          instance.responses.retrieve(id) as unknown as Promise<OracleResponse>,
      },
    };
  };
}

function buildOpenRouterHeaders(): Record<string, string> {
  const headers: Record<string, string> = {};
  const referer =
    process.env.OPENROUTER_REFERER ??
    process.env.OPENROUTER_HTTP_REFERER ??
    "https://github.com/steipete/oracle";
  const title = process.env.OPENROUTER_TITLE ?? "Oracle CLI";
  if (referer) {
    headers["HTTP-Referer"] = referer;
  }
  if (title) {
    headers["X-Title"] = title;
  }
  return headers;
}

function loadCustomClientFactory(): ClientFactory | null {
  const override = process.env.ORACLE_CLIENT_FACTORY;
  if (!override) {
    return null;
  }

  if (override === "INLINE_TEST_FACTORY") {
    return () => ({
      responses: {
        create: async () => ({ id: "inline-test", status: "completed" }),
        stream: async () => ({
          [Symbol.asyncIterator]: () => ({
            async next() {
              return { done: true, value: undefined };
            },
          }),
          finalResponse: async () => ({ id: "inline-test", status: "completed" }),
        }),
        retrieve: async (id: string) => ({ id, status: "completed" }),
      },
    });
  }
  try {
    const require = createRequire(import.meta.url);
    const resolved = path.isAbsolute(override) ? override : path.resolve(process.cwd(), override);
    const moduleExports = require(resolved);
    const factory =
      typeof moduleExports === "function"
        ? moduleExports
        : typeof moduleExports?.default === "function"
          ? moduleExports.default
          : typeof moduleExports?.createClientFactory === "function"
            ? moduleExports.createClientFactory
            : null;
    if (typeof factory === "function") {
      return factory as ClientFactory;
    }
    console.warn(`Custom client factory at ${resolved} did not export a function.`);
  } catch (error) {
    console.warn(`Failed to load ORACLE_CLIENT_FACTORY module "${override}":`, error);
  }
  return null;
}

function buildOpenRouterCompletionClient(instance: OpenAI, selectedModel?: string): ClientLike {
  const claudeId = /^(?:anthropic\/)?claude-/;
  const adaptRequest = (body: OracleRequestBody) => {
    const messages: { role: "system" | "user" | "assistant"; content: string }[] = [];
    if (body.instructions) {
      messages.push({ role: "system", content: body.instructions });
    }
    for (const entry of body.input) {
      const textParts = entry.content
        .map((c) => (c.type === "input_text" ? c.text : ""))
        .filter((t) => t)
        .join("\n\n");
      messages.push({
        role: entry.role ?? "user",
        content: textParts,
      });
    }
    const base: Omit<ChatCompletionCreateParamsNonStreaming, "stream"> = {
      model: body.model,
      messages,
      max_tokens: body.max_output_tokens,
      // Custom gateways use Chat Completions, whose effort field differs from Responses.
      ...(body.reasoning?.effort ? { reasoning_effort: body.reasoning.effort } : {}),
    };
    return base;
  };

  function claudeLimit(
    model: string,
    choice?: { finish_reason: string | null; native_finish_reason?: string },
  ) {
    if (!claudeId.test(model) && !claudeId.test(selectedModel ?? "")) return undefined;
    return (
      claudeLimitReason(choice?.native_finish_reason) ?? claudeLimitReason(choice?.finish_reason)
    );
  }

  const adaptResponse = (
    id: string | undefined,
    text: string,
    usage: ChatCompletion["usage"],
    limit?: string,
  ): OracleResponse => ({
    id: id ?? `openrouter-${Date.now()}`,
    status: limit ? "incomplete" : "completed",
    ...(limit && { incomplete_details: { reason: limit } }),
    output_text: [text],
    output: [{ type: "text", text }],
    usage: usage && {
      input_tokens: usage.prompt_tokens,
      input_tokens_details: usage.prompt_tokens_details,
      output_tokens: usage.completion_tokens,
      reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens,
      total_tokens: usage.total_tokens,
    },
  });

  const stream = async (body: OracleRequestBody): Promise<ResponseStreamLike> => {
    const streaming = { ...adaptRequest(body), stream: true as const };
    let finalUsage: ChatCompletion["usage"] | undefined;
    let finalId: string | undefined;
    let limit: string | undefined;
    let aggregated = "";

    async function* iterator() {
      const completion = await instance.chat.completions.create(streaming);
      let receivedChunk = false;
      for await (const chunk of completion) {
        receivedChunk = true;
        finalId = chunk.id ?? finalId;
        limit ??= claudeLimit(body.model, chunk.choices?.[0]);
        const delta = chunk.choices?.[0]?.delta?.content ?? "";
        if (delta) {
          aggregated += delta;
          yield { type: "chunk", delta };
        }
        if (chunk.usage) {
          finalUsage = chunk.usage;
        }
      }
      if (!receivedChunk) {
        throw new Error(
          "Gateway returned no chat completion chunks. Check that it supports streaming.",
        );
      }
    }

    const gen = iterator();

    return {
      [Symbol.asyncIterator]() {
        return gen;
      },
      async finalResponse(): Promise<OracleResponse> {
        // A caller may ask for the final answer before reading any deltas.
        for await (const _ of gen) {
          /* drain the remaining chunks */
        }
        return adaptResponse(finalId, aggregated, finalUsage, limit);
      },
    };
  };

  const create = async (body: OracleRequestBody): Promise<OracleResponse> => {
    const response = await instance.chat.completions.create({
      ...adaptRequest(body),
      stream: false,
    });
    return adaptResponse(
      response.id,
      response.choices?.[0]?.message?.content ?? "",
      response.usage,
      claudeLimit(body.model, response.choices?.[0]),
    );
  };

  return {
    responses: {
      stream,
      create,
      retrieve: async () => {
        throw new Error("retrieve is not supported for OpenRouter chat/completions fallback.");
      },
    },
  };
}
