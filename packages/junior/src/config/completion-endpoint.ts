// The completion endpoint group: an optional OpenAI-compatible endpoint that
// serves ordinary completions instead of AI Gateway. Embeddings, reranking,
// decisions, web search, transcription, and image generation stay on Gateway.
import type { Api, Model } from "@earendil-works/pi-ai/compat";
import * as z from "zod";
import { toOptionalTrimmed } from "@/chat/optional-string";
import { resolveGatewayModel } from "@/chat/pi/gateway-models";
import { optionCheck, type Env } from "@/config/fields";

/** The pi-ai provider id of the completion endpoint. */
export const COMPLETION_ENDPOINT_PROVIDER = "openai-compatible" as const;

function isApiRoot(value: string): boolean {
  const url = URL.parse(value);
  return (
    url !== null &&
    ["http:", "https:"].includes(url.protocol) &&
    !url.username &&
    !url.password &&
    !/[?#]/.test(value)
  );
}

const price = z.number().nonnegative();

// Output shares the window with input, so it must leave room for input.
const completionModelSchema = z
  .strictObject({
    contextWindow: z.number().int().positive(),
    maxTokens: z.number().int().positive(),
    input: z
      .array(z.enum(["text", "image"]))
      .refine((input) => input.includes("text"), "must include text"),
    reasoning: z.boolean(),
    /** Prices in USD per million tokens. */
    cost: z.strictObject({
      input: price,
      output: price,
      cacheRead: price,
      cacheWrite: price,
    }),
  })
  .refine(
    (model) => model.maxTokens < model.contextWindow,
    "maxTokens must be less than contextWindow",
  );

const apiSchema = z.enum(["chat-completions", "responses"]);
const modelsSchema = z.record(z.string(), completionModelSchema);

/** An OpenAI-compatible endpoint for ordinary completions. */
export const completionEndpointSchema = z
  .strictObject({
    baseUrl: z
      .string()
      .refine(
        isApiRoot,
        optionCheck(
          "AI_COMPLETION_BASE_URL must be an HTTP or HTTPS API root without credentials, query, or fragment",
        ),
      ),
    apiKey: z.string(),
    api: apiSchema.default("chat-completions"),
    /** Every model that the endpoint serves, by its exact id. */
    models: modelsSchema,
  })
  .optional();

export type CompletionEndpoint = NonNullable<
  z.output<typeof completionEndpointSchema>
>;

/** Env var that sets each endpoint field, for error messages. */
export const completionEndpointEnvNames: Record<string, string> = {
  "completionEndpoint.baseUrl": "AI_COMPLETION_BASE_URL",
  "completionEndpoint.apiKey": "AI_COMPLETION_API_KEY",
  "completionEndpoint.api": "AI_COMPLETION_API",
  "completionEndpoint.models": "AI_COMPLETION_MODELS",
};

function parseApi(rawValue: string | undefined) {
  const api = apiSchema.optional().safeParse(rawValue);
  if (!api.success) {
    throw new Error("AI_COMPLETION_API must be chat-completions or responses");
  }
  return api.data;
}

function parseModels(rawValue: string | undefined) {
  if (rawValue === undefined) return undefined;
  let json: unknown;
  try {
    json = JSON.parse(rawValue);
  } catch {
    throw new Error("AI_COMPLETION_MODELS must be a JSON object");
  }
  const models = modelsSchema.safeParse(json);
  if (!models.success) {
    throw new Error(
      `AI_COMPLETION_MODELS is invalid: ${z.prettifyError(models.error)}`,
    );
  }
  return models.data;
}

/** Read the endpoint from env. One set variable makes the others required. */
export function readCompletionEndpointEnv(env: Env) {
  const endpoint = {
    baseUrl: toOptionalTrimmed(env["AI_COMPLETION_BASE_URL"]),
    apiKey: toOptionalTrimmed(env["AI_COMPLETION_API_KEY"]),
    api: parseApi(toOptionalTrimmed(env["AI_COMPLETION_API"])),
    models: parseModels(toOptionalTrimmed(env["AI_COMPLETION_MODELS"])),
  };
  return Object.values(endpoint).some((value) => value !== undefined)
    ? endpoint
    : undefined;
}

/**
 * Resolve the model of an ordinary completion: a declared model of the
 * endpoint when there is one, else an AI Gateway model.
 */
export function resolveCompletionModel(
  endpoint: CompletionEndpoint | undefined,
  modelId: string,
): Model<Api> {
  if (!endpoint) return resolveGatewayModel(modelId);
  const declared = Object.hasOwn(endpoint.models, modelId)
    ? endpoint.models[modelId]
    : undefined;
  if (!declared) {
    throw new Error(
      `Unknown completion endpoint model id: ${modelId}. Add it to AI_COMPLETION_MODELS.`,
    );
  }
  return {
    ...declared,
    id: modelId,
    name: modelId,
    provider: COMPLETION_ENDPOINT_PROVIDER,
    api:
      endpoint.api === "responses" ? "openai-responses" : "openai-completions",
    baseUrl: endpoint.baseUrl,
    thinkingLevelMap: {
      // Send no effort when none is asked for. A model that always reasons
      // can reject "none".
      off: null,
      minimal: "minimal",
      low: "low",
      medium: "medium",
      high: "high",
      xhigh: "xhigh",
    },
  };
}
