import type { AppContext } from "@/app/context-types";
import {
  createModels,
  createProvider,
  type ProviderAuth,
} from "@earendil-works/pi-ai";
import {
  stream as streamAnthropic,
  streamSimple as streamSimpleAnthropic,
} from "@earendil-works/pi-ai/api/anthropic-messages";
import {
  streamSimple as streamSimpleCompletions,
  stream as streamCompletions,
} from "@earendil-works/pi-ai/api/openai-completions";
import {
  streamSimple as streamSimpleResponses,
  stream as streamResponses,
} from "@earendil-works/pi-ai/api/openai-responses";
import {
  type Api,
  type Model,
  streamSimple,
} from "@earendil-works/pi-ai/compat";
import { normalizeContext } from "@earendil-works/pi-ai/utils/transcript";
import { withEnabledGatewayProviders } from "@/chat/gateway-providers/routing";
import { withChatSpanAttributes } from "@/chat/pi/chat-span";
import { COMPLETION_ENDPOINT_PROVIDER } from "@/config/completion-endpoint";
import { GATEWAY_PROVIDER } from "@/chat/pi/gateway-models";
import { withKeptSystemPrompt } from "./kept-system-prompt";

/** A pi-ai `streamSimple` function that one app owns. */
export type ModelStream = typeof streamSimple;

function isMessagesModel(
  model: Model<Api>,
): model is Model<"anthropic-messages"> {
  return model.api === "anthropic-messages";
}

function isModelOf<TApi extends Api>(
  model: Model<Api>,
  api: TApi,
): model is Model<TApi> {
  return model.api === api;
}

// Called directly for the same reason as Messages: the dynamic `import()` of
// pi-ai's provider registration breaks in the bundle.
const otherModelStream: ModelStream = (model, context, options) =>
  isModelOf(model, "openai-completions")
    ? streamSimpleCompletions(model, normalizeContext(context), options)
    : isModelOf(model, "openai-responses")
      ? streamSimpleResponses(model, normalizeContext(context), options)
      : streamSimple(model, context, options);

/**
 * Build the model stream of one app. Messages calls carry the `only` list of
 * the providers that the app enables, and call pi-ai's Messages stream
 * directly: pi-ai's own provider registration uses dynamic `import()`, which
 * rolldown breaks. The APIs of a completion endpoint do the same. Each request
 * sends its kept system prompt (`kept-system-prompt.ts`).
 */
export function modelStreamFor(
  app: Pick<AppContext, "state" | "gatewayProviderCopies">,
): ModelStream {
  const messages = withEnabledGatewayProviders(app, streamSimpleAnthropic);
  return withKeptSystemPrompt(app, (model, context, options) =>
    isMessagesModel(model)
      ? messages(model, normalizeContext(context), options)
      : otherModelStream(model, context, options),
  );
}

// Each call passes its key. A call without one fails, as in `modelStreamFor`:
// no env key fallback.
function callerKeyAuth(name: string): ProviderAuth {
  return {
    apiKey: {
      name,
      resolve: async ({ credential }) =>
        credential ? { auth: { apiKey: credential.key } } : undefined,
    },
  };
}

/**
 * `modelStreamFor` for callers that record no `gen_ai.chat` span of their
 * own. Messages calls go through an app-owned pi-ai `Models`, which the SDK's
 * `piAiIntegration` traces, and `withChatSpanAttributes` adds Junior's
 * attributes to that span.
 */
export function tracedModelStreamFor(
  app: Pick<AppContext, "state" | "gatewayProviderCopies">,
): ModelStream {
  const models = createModels();
  models.setProvider(
    createProvider({
      id: GATEWAY_PROVIDER,
      auth: callerKeyAuth("Vercel AI Gateway API key"),
      models: [],
      api: {
        // Junior calls only `streamSimple`.
        stream: streamAnthropic,
        streamSimple: withChatSpanAttributes(
          withEnabledGatewayProviders(app, streamSimpleAnthropic),
        ),
      },
    }),
  );
  models.setProvider(
    createProvider<"openai-completions" | "openai-responses">({
      id: COMPLETION_ENDPOINT_PROVIDER,
      auth: callerKeyAuth("Completion endpoint API key"),
      models: [],
      api: {
        "openai-completions": {
          stream: streamCompletions,
          streamSimple: withChatSpanAttributes(streamSimpleCompletions),
        },
        "openai-responses": {
          stream: streamResponses,
          streamSimple: withChatSpanAttributes(streamSimpleResponses),
        },
      },
    }),
  );
  return withKeptSystemPrompt(app, (model, context, options) =>
    isMessagesModel(model) || model.provider === COMPLETION_ENDPOINT_PROVIDER
      ? models.streamSimple(model, context, options)
      : streamSimple(model, context, options),
  );
}
