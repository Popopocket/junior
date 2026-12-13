import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import * as z from "zod";
import { completeObject, completeText } from "@/chat/core-model";
import { createGatewayModelClient } from "@/turn-steps/consumer";
import { createTestAppContext } from "../fixtures/app-context";
import { mswServer } from "../msw/server";

const BASE_URL = "https://models.example.test/v1";
const MODEL = "tenant/main";

const bodySchema = z.looseObject({
  model: z.string(),
  stream: z.boolean().optional(),
});

function sse(events: object[]): Response {
  return new HttpResponse(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

const chatUsage = { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 };
const responsesUsage = { input_tokens: 10, output_tokens: 5, total_tokens: 15 };

function chatReply(text: string, stream: boolean): Response {
  const base = { id: "chat-1", created: 1, model: MODEL };
  if (!stream) {
    return HttpResponse.json({
      ...base,
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content: text },
          finish_reason: "stop",
        },
      ],
      usage: chatUsage,
    });
  }
  const chunk = { ...base, object: "chat.completion.chunk" };
  return sse([
    { ...chunk, choices: [{ index: 0, delta: { content: text } }] },
    {
      ...chunk,
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: chatUsage,
    },
  ]);
}

function responsesReply(text: string, stream: boolean): Response {
  const item = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = {
    id: "resp_1",
    object: "response",
    created_at: 1,
    model: MODEL,
    status: "completed",
    output: [item],
    usage: responsesUsage,
  };
  if (!stream) return HttpResponse.json(response);
  return sse([
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    {
      type: "response.content_part.added",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      part: { type: "output_text", text: "", annotations: [] },
    },
    {
      type: "response.output_text.delta",
      item_id: item.id,
      output_index: 0,
      content_index: 0,
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item },
    { type: "response.completed", response },
  ]);
}

describe.each([
  { api: "chat-completions", path: "/chat/completions", reply: chatReply },
  { api: "responses", path: "/responses", reply: responsesReply },
])("completion endpoint over $api", ({ api, path, reply }) => {
  // Unhandled requests fail, so a request to AI Gateway fails the test.
  function setup(text: string) {
    const requests: Array<z.output<typeof bodySchema>> = [];
    mswServer.use(
      http.post(`${BASE_URL}${path}`, async ({ request }) => {
        expect(request.headers.get("authorization")).toBe(
          "Bearer endpoint-key",
        );
        const body = bodySchema.parse(await request.json());
        requests.push(body);
        return reply(text, body.stream === true);
      }),
    );
    const app = createTestAppContext({
      env: {
        AI_COMPLETION_BASE_URL: BASE_URL,
        AI_COMPLETION_API_KEY: "endpoint-key",
        AI_COMPLETION_API: api,
        AI_COMPLETION_MODELS: JSON.stringify({
          [MODEL]: {
            contextWindow: 128_000,
            maxTokens: 8_000,
            input: ["text"],
            reasoning: true,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
          },
        }),
        AI_MODEL: MODEL,
        AI_FAST_MODEL: MODEL,
        AI_GUARDIAN_MODEL: MODEL,
        AI_VISION_MODEL: "",
        AI_REFUSAL_FALLBACK_MODEL: undefined,
      },
    });
    return { app, requests };
  }

  it("serves text completions with the endpoint's key and prices", async () => {
    const { app, requests } = setup("Hello.");
    const result = await completeText(app, {
      modelId: MODEL,
      operation: "image_prompt_enrichment",
      cost: { owner: "none" },
      messages: [{ role: "user", content: "Hi", timestamp: 1 }],
    });
    expect(result.text).toBe("Hello.");
    expect(result.message.usage.cost.total).toBeCloseTo(0.00002, 10);
    expect(requests).toMatchObject([{ model: MODEL }]);
    // The model uses its own default when the call asks for no level.
    expect(requests[0]).not.toHaveProperty("reasoning_effort");
  });

  it("serves structured completions", async () => {
    const { app, requests } = setup('{"count":3}');
    const result = await completeObject(app, {
      modelId: MODEL,
      operation: "image_prompt_enrichment",
      cost: { owner: "none" },
      prompt: "Count",
      schema: z.object({ count: z.number() }),
    });
    expect(result.object).toEqual({ count: 3 });
    expect(result.costUsd).toBeCloseTo(0.00002, 10);
    expect(requests).toMatchObject([{ model: MODEL }]);
  });

  it("serves the model requests of a Turn", async () => {
    const { app, requests } = setup("Done.");
    const { message, failure } = await createGatewayModelClient(
      app,
      (send) => send,
    ).complete(
      {
        model: {
          id: MODEL,
          reasoning: "low",
          recordContent: false,
          refusalFallbackId: null,
        },
        session: "conversation-1",
        context: { messages: [{ role: "user", content: "Hi", timestamp: 1 }] },
      },
      new AbortController().signal,
    );
    expect(failure).toBeUndefined();
    expect(message.content).toMatchObject([{ type: "text", text: "Done." }]);
    expect(JSON.stringify(requests)).toContain('"low"');
  });
});
