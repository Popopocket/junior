import { describe, expect, it } from "vitest";
import { loadConfig } from "@/config";

const BASE_ENV = {
  DATABASE_URL: "postgres://user:pass@pooled.example.test/neon",
  JUNIOR_ENCRYPTION_KEYS: `k1:${Buffer.alloc(32, 1).toString("base64")}`,
};

describe("completion endpoint config", () => {
  const MODELS = {
    "tenant/main": {
      contextWindow: 128_000,
      maxTokens: 28_000,
      input: ["text"],
      reasoning: true,
      cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
    },
  };
  const ENV = {
    ...BASE_ENV,
    AI_COMPLETION_BASE_URL: "https://models.example.test/v1",
    AI_COMPLETION_API_KEY: "endpoint-key",
    AI_COMPLETION_MODELS: JSON.stringify(MODELS),
    AI_MODEL: "tenant/main",
    AI_GUARDIAN_MODEL: "tenant/main",
    AI_VISION_MODEL: "",
  };

  it("stays unset without endpoint variables", () => {
    expect(loadConfig({ env: BASE_ENV }).completionEndpoint).toBeUndefined();
  });

  it("serves declared models and leaves output room in the context window", () => {
    const config = loadConfig({ env: ENV });
    expect(config.completionEndpoint?.api).toBe("chat-completions");
    expect(config.bot).toMatchObject({
      modelId: "tenant/main",
      fastModelId: "tenant/main",
      contextWindowTokens: 100_000,
      modelAcceptsImages: false,
    });
  });

  it.each([
    [{ AI_COMPLETION_API_KEY: "" }, "AI_COMPLETION_API_KEY is required"],
    [{ AI_COMPLETION_MODELS: "" }, "AI_COMPLETION_MODELS is required"],
    [{ AI_COMPLETION_MODELS: "{" }, "AI_COMPLETION_MODELS must be a JSON"],
    [{ AI_COMPLETION_API: "chat" }, "AI_COMPLETION_API must be"],
    [
      { AI_COMPLETION_BASE_URL: "https://user:pw@models.example.test/v1" },
      "without credentials",
    ],
    [
      { AI_GUARDIAN_MODEL: undefined },
      "Unknown completion endpoint model id: openai/gpt-6-luna",
    ],
  ])("rejects an incomplete endpoint: %o", (env, message) => {
    expect(() => loadConfig({ env: { ...ENV, ...env } })).toThrow(message);
  });
});
