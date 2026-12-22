import {
  GoogleGenAI,
  HarmCategory,
  HarmBlockThreshold,
  type GenerateContentResponse,
  type GenerateContentResponseUsageMetadata,
} from "@google/genai";
import type {
  ClientLike,
  ModelName,
  OracleRequestBody,
  OracleResponse,
  ResponseStreamLike,
} from "./types.js";
import { resolveGeminiModelId } from "./geminiModels.js";
import { DEFAULT_GEMINI_MODEL } from "./config.js";
export { resolveGeminiModelId } from "./geminiModels.js";

// Gemini reports thinking tokens outside candidatesTokenCount but bills them at the output rate.
function adaptGeminiUsage(
  usageMetadata?: GenerateContentResponseUsageMetadata,
): NonNullable<OracleResponse["usage"]> {
  const inputTokens = usageMetadata?.promptTokenCount ?? 0;
  const thoughtsTokens = usageMetadata?.thoughtsTokenCount;
  const outputTokens = (usageMetadata?.candidatesTokenCount ?? 0) + (thoughtsTokens ?? 0);
  return {
    input_tokens: inputTokens,
    output_tokens: outputTokens,
    reasoning_tokens: thoughtsTokens,
    total_tokens: inputTokens + outputTokens,
  };
}

export function createGeminiClient(
  apiKey: string,
  modelName: ModelName = DEFAULT_GEMINI_MODEL,
  resolvedModelId?: string,
): ClientLike {
  const modelId = resolvedModelId ?? resolveGeminiModelId(modelName);
  const genAI = new GoogleGenAI({ apiKey });

  const adaptBodyToGemini = (body: OracleRequestBody) => {
    const contents = body.input.map((inputItem) => ({
      role: inputItem.role === "user" ? "user" : "model",
      parts: inputItem.content
        .filter((part) => part.type === "input_text")
        .map(({ text }) => ({ text })),
    }));
    const tools = body.tools
      ?.filter((tool) => tool.type === "web_search_preview")
      .map(() => ({ googleSearch: {} }));
    const safetySettings = [
      HarmCategory.HARM_CATEGORY_HARASSMENT,
      HarmCategory.HARM_CATEGORY_HATE_SPEECH,
      HarmCategory.HARM_CATEGORY_SEXUALLY_EXPLICIT,
      HarmCategory.HARM_CATEGORY_DANGEROUS_CONTENT,
    ].map((category) => ({ category, threshold: HarmBlockThreshold.BLOCK_NONE }));

    const systemInstruction = body.instructions
      ? { role: "system", parts: [{ text: body.instructions }] }
      : undefined;

    return {
      model: modelId,
      contents,
      config: {
        // GenAI 3 defaults to v1, which does not expose every preview model.
        httpOptions: { apiVersion: genAI.vertexai ? "v1beta1" : "v1beta" },
        maxOutputTokens: body.max_output_tokens,
        safetySettings,
        tools,
        systemInstruction,
      },
    };
  };

  const responseFor = (
    texts: string[],
    { responseId, usageMetadata }: Pick<GenerateContentResponse, "responseId" | "usageMetadata">,
  ): OracleResponse => ({
    id: responseId ?? `gemini-${Date.now()}`,
    status: "completed",
    output_text: texts,
    output: texts.map((text) => ({ type: "text", text })),
    usage: adaptGeminiUsage(usageMetadata),
  });

  const enrichGeminiError = (error: unknown): Error => {
    const message = error instanceof Error ? error.message : String(error);
    if (message.includes("404")) {
      return new Error(
        `Gemini model not available to this API key/region. Confirm preview access and model ID (${modelId}). Original: ${message}`,
      );
    }
    return error instanceof Error ? error : new Error(message);
  };

  return {
    responses: {
      stream: (body: OracleRequestBody): ResponseStreamLike => {
        const geminiBody = adaptBodyToGemini(body);
        let result: OracleResponse | undefined;
        let aggregatedText = "";
        let lastUsage: GenerateContentResponseUsageMetadata | undefined;
        let responseId: string | undefined;
        async function* iterator() {
          let streamingResp: Awaited<ReturnType<typeof genAI.models.generateContentStream>>;
          try {
            streamingResp = await genAI.models.generateContentStream(geminiBody);
          } catch (error) {
            throw enrichGeminiError(error);
          }
          for await (const chunk of streamingResp) {
            const text = chunk.text;
            if (text) {
              aggregatedText += text;
              yield { type: "chunk", delta: text };
            }
            if (chunk.usageMetadata) {
              lastUsage = chunk.usageMetadata;
            }
            if (chunk.responseId) {
              responseId = chunk.responseId;
            }
          }
          result = responseFor([aggregatedText], { responseId, usageMetadata: lastUsage });
        }

        const generator = iterator();

        return {
          [Symbol.asyncIterator]: () => generator,
          finalResponse: async () => {
            // finalResponse can be the first consumer of the stream.
            if (!result) {
              for await (const _ of generator) {
                /* drain the remaining chunks */
              }
            }
            if (!result) throw new Error("Response promise not initialized");
            return result;
          },
        };
      },
      create: async (body: OracleRequestBody): Promise<OracleResponse> => {
        const geminiBody = adaptBodyToGemini(body);
        let result: Awaited<ReturnType<typeof genAI.models.generateContent>>;
        try {
          result = await genAI.models.generateContent(geminiBody);
        } catch (error) {
          throw enrichGeminiError(error);
        }
        const texts = (result.candidates ?? []).flatMap(
          (candidate) =>
            candidate.content?.parts?.flatMap((part) => (part.text ? [part.text] : [])) ?? [],
        );
        return responseFor(texts, result);
      },
      retrieve: async (id: string): Promise<OracleResponse> => {
        return {
          id,
          status: "error",
          error: { message: "Retrieve by ID not supported for Gemini API yet." },
        };
      },
    },
  };
}
