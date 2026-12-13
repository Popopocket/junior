/**
 * Deterministic pull request merge policy enforced before credential grant.
 */
import { EgressPolicyDenied } from "@sentry/junior-plugin-api";
import * as z from "zod";

const MERGE_PATH = /^\/repos\/[^/]+\/[^/]+\/pulls\/[1-9]\d*\/merge$/;
const mergeBodySchema = z.object({
  sha: z.string().regex(/^[a-f0-9]{40}$/i),
});

/** Return whether a request merges a pull request through REST. */
export function isGitHubPullRequestMerge(
  method: string,
  upstreamUrl: URL,
): boolean {
  return (
    method === "PUT" &&
    upstreamUrl.hostname.toLowerCase() === "api.github.com" &&
    MERGE_PATH.test(upstreamUrl.pathname.toLowerCase())
  );
}

/**
 * Require the full reviewed head SHA, so that GitHub rejects the merge when
 * the head changed after the review.
 */
export function assertGitHubPullRequestMergePinned(input: {
  bodyText?: string;
  method: string;
  upstreamUrl: URL;
}): void {
  if (!isGitHubPullRequestMerge(input.method, input.upstreamUrl)) return;
  let body: unknown;
  try {
    body = JSON.parse(input.bodyText ?? "");
  } catch {
    body = undefined;
  }
  if (!mergeBodySchema.safeParse(body).success) {
    throw new EgressPolicyDenied(
      "GitHub pull request merge requires the full reviewed head SHA in the JSON sha field.",
    );
  }
}
