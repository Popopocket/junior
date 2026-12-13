/**
 * Credentials of ordinary completions: the key of the configured completion
 * endpoint, else the AI Gateway credential. Neither falls back to the other.
 */
import type { CompletionEndpoint } from "@/config/completion-endpoint";
import {
  resolveGatewayCredential,
  type GatewayCredential,
} from "@/chat/pi/gateway-auth";

type CompletionConfig = {
  aiGateway: { apiKey?: string | undefined };
  completionEndpoint?: CompletionEndpoint | undefined;
};

/** Resolve the bearer credential of an ordinary completion. */
export async function resolveCompletionCredential({
  aiGateway,
  completionEndpoint,
}: CompletionConfig): Promise<
  GatewayCredential | { mode: "completion_endpoint"; token: string }
> {
  return completionEndpoint
    ? { mode: "completion_endpoint", token: completionEndpoint.apiKey }
    : await resolveGatewayCredential(aiGateway.apiKey);
}

/** Resolve the bearer token string of an ordinary completion. */
export async function getCompletionApiKey(
  config: CompletionConfig,
): Promise<string> {
  return (await resolveCompletionCredential(config)).token;
}
