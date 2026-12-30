import { afterEach, describe, expect, test } from "bun:test";
import { classifyError } from "../../retry";
import type { CanonicalRequest, CanonicalStreamChunk } from "../../types";
import { commandCodeAdapter } from "../adapter";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const SESSION_HEADER = "CommandCode-Session-Id";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-/;
const credential = { apiKey: "test-key", accountId: "acc_1" };

const probeRequest: CanonicalRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "test" }] }],
  stream: true,
};

interface CapturedCall {
  url: string;
  init: RequestInit & { timeout?: unknown };
  headers: Record<string, string>;
  body: Record<string, unknown> & { messages: Record<string, unknown>[] };
}

const JSON_REPLY = JSON.stringify({
  choices: [
    {
      message: {
        role: "assistant",
        content: "Hello",
        reasoning_content: "The user wants me to say hello",
      },
      finish_reason: "length",
    },
  ],
  usage: { prompt_tokens: 7416, completion_tokens: 16 },
});

const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (d: unknown, finish_reason: string | null = null) =>
  sse({ choices: [{ delta: d, finish_reason }] });

/** Serves the body as discrete network chunks, to exercise line buffering. */
function stubFetch(chunks: string[] = [JSON_REPLY], status = 200) {
  const calls: CapturedCall[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({
      url,
      init,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    });
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(Buffer.from(chunk));
        controller.close();
      },
    });
    return new Response(stream, { status });
  }) as unknown as typeof fetch;
  return calls;
}

function only(calls: CapturedCall[]): CapturedCall {
  const call = calls[0];
  if (!call || calls.length !== 1) {
    throw new Error(`expected one fetch, got ${calls.length}`);
  }
  return call;
}

async function sent(
  req: Partial<CanonicalRequest> = {},
  model = "zai-org/GLM-5.4",
  cred: typeof credential = credential,
): Promise<CapturedCall> {
  const calls = stubFetch();
  await commandCodeAdapter.send({ ...probeRequest, ...req }, cred, model);
  return only(calls);
}

async function drain(stream: ReadableStream<CanonicalStreamChunk>) {
  const chunks: CanonicalStreamChunk[] = [];
  let error: unknown;
  try {
    for await (const chunk of stream) chunks.push(chunk);
  } catch (err) {
    error = err;
  }
  return { chunks, error };
}

const stream = (model = "zai-org/GLM-5.4") =>
  commandCodeAdapter.sendStream(probeRequest, credential, model);

const failure = (promise: Promise<unknown>) =>
  promise.then(
    () => {
      throw new Error("expected a rejection");
    },
    (err: unknown) => err,
  );

describe("commandCodeAdapter request", () => {
  test("posts OpenAI chat completions to the Provider API", async () => {
    const { url, headers, body } = await sent({
      tools: [{ name: "Read", description: "d", parameters: { type: "x" } }],
    });

    expect(url).toBe("https://api.commandcode.ai/provider/v1/chat/completions");
    expect(Object.keys(headers).sort()).toEqual([
      "Authorization",
      SESSION_HEADER,
      "Content-Type",
    ]);
    expect(headers.Authorization).toBe("Bearer test-key");
    // send() is never a stream, even when the request asked for one.
    expect(body).toEqual({
      model: "zai-org/GLM-5.4",
      messages: [{ role: "user", content: "test" }],
      stream: false,
      tools: [
        {
          type: "function",
          function: {
            name: "Read",
            description: "d",
            parameters: { type: "x" },
          },
        },
      ],
    });
  });

  test("uses the provider's base URL and asks for usage when streaming", async () => {
    const calls = stubFetch([delta({ content: "x" })]);
    await commandCodeAdapter.sendStream(
      probeRequest,
      credential,
      "Qwen/Qwen3.8-Max",
      "https://proxy.example/",
    );

    const { url, body, headers } = only(calls);
    expect(url).toBe("https://proxy.example/provider/v1/chat/completions");
    expect(body.model).toBe("Qwen/Qwen3.8-Max");
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(headers[SESSION_HEADER]).toMatch(UUID);
  });

  test("clamps max_tokens and forwards temperature only when sent", async () => {
    const { body } = await sent({ maxTokens: 500_000, temperature: 0 });
    expect(body.max_tokens).toBe(200_000);
    expect(body.temperature).toBe(0);
    expect((await sent({ maxTokens: 0 })).body).not.toHaveProperty(
      "max_tokens",
    );
  });

  test("forwards stop and tool_choice, the latter only with tools", async () => {
    const tools = [{ name: "Read" }];
    const { body } = await sent({
      tools,
      toolChoice: { name: "Read" },
      stop: ["END"],
    });
    expect(body.stop).toEqual(["END"]);
    expect(body.tool_choice).toEqual({
      type: "function",
      function: { name: "Read" },
    });
    expect((await sent({ tools, toolChoice: "none" })).body.tool_choice).toBe(
      "none",
    );
    expect((await sent({ toolChoice: "none" })).body).not.toHaveProperty(
      "tool_choice",
    );
  });

  test("the session id is stable per conversation and account", async () => {
    const id = async (...args: Parameters<typeof sent>) =>
      (await sent(...args)).headers[SESSION_HEADER];
    const base = await id();

    expect(base).toMatch(UUID);
    expect(
      await id({
        messages: [
          ...probeRequest.messages,
          { role: "assistant", content: [{ type: "text", text: "yes" }] },
          { role: "user", content: [{ type: "text", text: "more" }] },
        ],
      }),
    ).toBe(base);
    expect(
      await id({
        messages: [{ role: "user", content: [{ type: "text", text: "b" }] }],
      }),
    ).not.toBe(base);
    expect(
      await id({}, "m", { apiKey: "test-key", accountId: "acc_2" }),
    ).not.toBe(base);
    // Rotating the key keeps the session: the key must not leak into the id.
    expect(await id({}, "m", { apiKey: "other-key", accountId: "acc_1" })).toBe(
      base,
    );
    expect(await id({ messages: [] })).toMatch(UUID);
  });

  test("forwards images for every model", async () => {
    const image = "data:image/png;base64,abc123";
    for (const model of ["moonshotai/Kimi-K3", "deepseek/deepseek-v4-pro"]) {
      const { body } = await sent(
        {
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "describe" },
                { type: "image", image },
              ],
            },
          ],
        },
        model,
      );
      expect(body.messages[0]?.content).toEqual([
        { type: "text", text: "describe" },
        { type: "image_url", image_url: { url: image } },
      ]);
    }
  });

  test("requires reasoning on assistant turns for MiMo models only", async () => {
    const messages: CanonicalRequest["messages"] = [
      ...probeRequest.messages,
      { role: "assistant", content: [{ type: "text", text: "a" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "because" },
          { type: "text", text: "b" },
        ],
      },
    ];
    const reasoning = async (model: string) =>
      (await sent({ messages }, model)).body.messages.map(
        (m) => m.reasoning_content,
      );

    expect(await reasoning("deepseek/deepseek-v4-pro")).toEqual([
      undefined,
      undefined,
      "because",
    ]);
    expect(await reasoning("xiaomi/mimo-v2.6-pro")).toEqual([
      undefined,
      "(prior reasoning summary unavailable)",
      "because",
    ]);
  });

  test("gives long generations more than Bun's own fetch timeout", async () => {
    expect((await sent()).init.timeout).toBe(false);
    const calls = stubFetch([delta({ content: "x" })]);
    await stream();
    await stream("claude-opus-5-6");
    expect(calls.map((c) => c.init.timeout)).toEqual([false, false]);
  });
});

describe("commandCodeAdapter Claude models", () => {
  const anthropicReply = JSON.stringify({
    content: [{ type: "text", text: "Hi" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 1, output_tokens: 1 },
  });

  test("go to the Messages endpoint with the session header", async () => {
    const calls = stubFetch([anthropicReply]);
    const res = await commandCodeAdapter.send(
      probeRequest,
      credential,
      "claude-sonnet-5-6",
    );
    await stream("claude-sonnet-5-6");

    expect(res.message.content).toEqual([{ type: "text", text: "Hi" }]);
    expect(calls).toHaveLength(2);
    for (const { url, headers } of calls) {
      expect(url).toBe("https://api.commandcode.ai/provider/v1/messages");
      expect(headers["x-api-key"]).toBe("test-key");
      expect(headers["anthropic-version"]).toBeDefined();
      expect(headers[SESSION_HEADER]).toMatch(UUID);
    }
  });

  test("report errors as Command Code", async () => {
    stubFetch(['{"error":{"message":"refused"}}'], 403);
    const err = await failure(
      commandCodeAdapter.send(probeRequest, credential, "claude-sonnet-5-6"),
    );
    expect(String(err)).toContain("Command Code API error 403: {");
    expect(classifyError(err)).toBe("request");
  });
});

describe("commandCodeAdapter response", () => {
  test("parses text, reasoning, usage and finish reason", async () => {
    stubFetch();
    const res = await commandCodeAdapter.send(probeRequest, credential, "m");
    expect(res).toEqual({
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "The user wants me to say hello" },
          { type: "text", text: "Hello" },
        ],
      },
      usage: { inputTokens: 7416, outputTokens: 16 },
      finishReason: "length",
    });
  });

  test("collects tool calls", async () => {
    stubFetch([
      JSON.stringify({
        choices: [
          {
            message: {
              content: null,
              reasoning: "alternate field name",
              tool_calls: [
                {
                  id: "tc_1",
                  type: "function",
                  function: { name: "Read", arguments: '{"path":"a.ts"}' },
                },
              ],
            },
            finish_reason: "tool_calls",
          },
        ],
      }),
    ]);
    const res = await commandCodeAdapter.send(probeRequest, credential, "m");
    expect(res.finishReason).toBe("tool_call");
    expect(res.message.content).toEqual([
      { type: "reasoning", text: "alternate field name" },
      {
        type: "tool_call",
        id: "tc_1",
        name: "Read",
        arguments: { path: "a.ts" },
      },
    ]);
  });

  test("streams events split across chunks, without a final newline", async () => {
    const body =
      delta({ reasoning: "hm" }) +
      delta({ content: "Hel" }) +
      delta({ content: "lo" }, "stop") +
      sse({
        choices: [],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }).trimEnd();
    stubFetch(body.match(/[\s\S]{1,17}/g) ?? []);

    const { chunks, error } = await drain(await stream());
    expect(error).toBeUndefined();
    expect(chunks).toEqual([
      { reasoning: "hm" },
      { delta: "Hel" },
      { delta: "lo" },
      { finishReason: "stop" },
      { usage: { inputTokens: 5, outputTokens: 2 } },
    ]);
  });
});

describe("commandCodeAdapter errors", () => {
  test("shows the text of a refusal", async () => {
    stubFetch([delta({ refusal: "cannot help" }, "content_filter")]);
    const { chunks } = await drain(await stream());
    expect(chunks).toEqual([
      { delta: "cannot help" },
      { finishReason: "content_filter" },
    ]);
  });

  const body = (code: string) =>
    JSON.stringify({
      error: { message: "no", type: "permission_error", code },
    });

  test("only an account-level 403 counts against the account", async () => {
    for (const [status, code, kind] of [
      [403, "content_policy_refused", "request"],
      [403, "model_region_unavailable", "request"],
      [403, "upgrade_required", "auth"],
      [401, "invalid_api_key", "auth"],
      [400, "unsupported_model", "request"],
      [429, "rate_limited", "rate_limit"],
    ] as const) {
      stubFetch([body(code)], status);
      const sendError = await failure(
        commandCodeAdapter.send(probeRequest, credential, "m"),
      );
      stubFetch([body(code)], status);
      const streamError = await failure(stream());

      for (const err of [sendError, streamError]) {
        expect(String(err)).toContain(`Command Code API error ${status}: `);
        expect(String(err)).toContain(code);
        expect(classifyError(err)).toBe(kind);
      }
    }
  });

  test("an error inside a 200 response is thrown, not swallowed", async () => {
    const error = { statusCode: 503, message: "overloaded" };

    stubFetch([JSON.stringify({ type: "error", error })]);
    await expect(
      commandCodeAdapter.send(probeRequest, credential, "m"),
    ).rejects.toThrow("Command Code API error 503: overloaded");

    stubFetch([sse({ error })]);
    const first = await drain(await stream());
    expect(first.chunks).toEqual([]);
    expect(first.error).toMatchObject({ status: 503 });

    stubFetch([delta({ content: "part" }) + sse({ error })]);
    const later = await drain(await stream());
    expect(later.chunks).toEqual([{ delta: "part" }]);
    expect(later.error).toMatchObject({ status: 503 });
  });
});
