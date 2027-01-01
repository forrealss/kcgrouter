import { afterEach, describe, expect, test } from "bun:test";

import { encodeAnthropicStream } from "../../../services/anthropic-sse-encoder.service";
import { classifyError, ProviderError } from "../../retry";
import type { CanonicalRequest, CanonicalStreamChunk } from "../../types";
import { assembleResponse, createQoderStream, qoderAdapter } from "../adapter";

/** Build a byte ReadableStream carrying the given SSE lines. */
function makeBody(lines: string[]): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(line));
      controller.close();
    },
  });
}

/** Drain a canonical chunk stream into an array. */
async function drain(
  stream: ReadableStream<CanonicalStreamChunk>,
): Promise<CanonicalStreamChunk[]> {
  const reader = stream.getReader();
  const chunks: CanonicalStreamChunk[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

function envelope(inner: string, status = 200): string {
  return `data: ${JSON.stringify({ statusCodeValue: status, body: inner })}\n\n`;
}

/** An envelope around an OpenAI chunk. */
function frame(chunk: unknown): string {
  return envelope(JSON.stringify(chunk));
}

const DONE = envelope("[DONE]");
const FINISH = frame({ choices: [{ delta: {}, finish_reason: "stop" }] });
const USAGE = frame({
  choices: [],
  usage: { prompt_tokens: 10, completion_tokens: 5 },
});

function text(content: string): string {
  return frame({ choices: [{ delta: { content } }] });
}

/** A body that never closes; `cancelled()` tells whether it was cancelled. */
function openBody(lines: string[]) {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const line of lines) controller.enqueue(encoder.encode(line));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { body, cancelled: () => cancelled };
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  return err;
}

describe("createQoderStream", () => {
  test("unwraps an OpenAI envelope chunk into a delta", async () => {
    const inner = JSON.stringify({ choices: [{ delta: { content: "hi" } }] });
    const chunks = await drain(
      await createQoderStream(makeBody([envelope(inner), DONE])),
    );
    expect(chunks.some((c) => c.delta === "hi")).toBe(true);
  });

  test("drains a trailing partial line without a newline", async () => {
    const inner = JSON.stringify({
      choices: [{ delta: { content: "tail" }, finish_reason: "stop" }],
    });
    // No trailing newline on the final line.
    const upstream = `data: ${JSON.stringify({ statusCodeValue: 200, body: inner })}`;
    const chunks = await drain(await createQoderStream(makeBody([upstream])));
    expect(chunks.some((c) => c.delta === "tail")).toBe(true);
    expect(chunks.some((c) => c.finishReason === "stop")).toBe(true);
  });

  test("an error after output fails the stream once the output was read", async () => {
    const stream = await createQoderStream(
      makeBody([text("a"), text("b"), envelope("boom", 500), text("leak")]),
    );
    const reader = stream.getReader();
    expect((await reader.read()).value?.delta).toBe("a");
    expect((await reader.read()).value?.delta).toBe("b");
    const err = await rejection(reader.read());
    expect(err.status).toBe(500);
    expect(err.message).toContain("boom");
  });

  test("a stream that ends without finish or [DONE] fails after its output", async () => {
    const stream = await createQoderStream(makeBody([text("half")]));
    const reader = stream.getReader();
    expect((await reader.read()).value?.delta).toBe("half");
    expect((await rejection(reader.read())).status).toBe(502);
  });

  test("a stream that ends after the finish reason is complete", async () => {
    const chunks = await drain(
      await createQoderStream(makeBody([text("hi"), FINISH])),
    );
    expect(chunks.at(-1)?.finishReason).toBe("stop");
  });

  test("a connection lost after the finish reason is not an error", async () => {
    const lines = [text("hi"), FINISH].map((l) => new TextEncoder().encode(l));
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = lines.shift();
        if (next) controller.enqueue(next);
        else controller.error(new Error("socket closed"));
      },
    });
    const chunks = await drain(await createQoderStream(body));
    expect(chunks.at(-1)?.finishReason).toBe("stop");
  });

  test("ends at finish + usage while the upstream keeps the socket open", async () => {
    const upstream = openBody([text("hi"), FINISH, USAGE]);
    const chunks = await drain(await createQoderStream(upstream.body));
    expect(chunks.filter((c) => c.finishReason)).toHaveLength(1);
    expect(chunks.find((c) => c.usage)?.usage).toEqual({
      inputTokens: 10,
      outputTokens: 5,
    });
    expect(upstream.cancelled()).toBe(true);
  });

  test("cancelling the stream while it waits cancels the upstream", async () => {
    const upstream = openBody([text("hi")]);
    const reader = (await createQoderStream(upstream.body)).getReader();
    await reader.read();
    const pending = reader.read();
    await reader.cancel();
    expect((await pending).done).toBe(true);
    expect(upstream.cancelled()).toBe(true);
  });

  test("a finish reason on the delta reaches Anthropic clients with usage", async () => {
    const lines = [
      frame({
        choices: [
          {
            delta: {
              tool_calls: [
                {
                  index: 0,
                  id: "call_1",
                  function: { name: "f", arguments: "{}" },
                },
              ],
            },
          },
        ],
      }),
      frame({ choices: [{ delta: { finish_reason: "tool_calls" } }] }),
      USAGE,
    ];
    const chunks = await drain(await createQoderStream(makeBody(lines)));
    expect(chunks.some((c) => c.finishReason === "tool_call")).toBe(true);

    const sse = await new Response(
      encodeAnthropicStream(await createQoderStream(makeBody(lines)), {
        model: "m",
      }),
    ).text();
    expect(sse).toContain('"stop_reason":"tool_use"');
    expect(sse).toContain('"output_tokens":5');
  });

  test("error_finish is an upstream error with the delta as message", async () => {
    const err = await rejection(
      createQoderStream(
        makeBody([
          frame({
            choices: [
              {
                delta: { content: "model crashed" },
                finish_reason: "error_finish",
              },
            ],
          }),
        ]),
      ),
    );
    expect(err.status).toBe(502);
    expect(err.message).toContain("model crashed");
  });

  test("reads an object body and input_tokens/output_tokens", async () => {
    const line = `data: ${JSON.stringify({
      statusCodeValue: "200",
      body: {
        choices: [{ delta: { content: "hi" }, finish_reason: "stop" }],
        usage: { input_tokens: 3, output_tokens: 4 },
      },
    })}\n\n`;
    const chunks = await drain(await createQoderStream(makeBody([line])));
    expect(chunks[0]?.delta).toBe("hi");
    expect(chunks[1]).toMatchObject({
      finishReason: "stop",
      usage: { inputTokens: 3, outputTokens: 4 },
    });
  });

  test("a leading comment and a frame split over reads lose nothing", async () => {
    const line = text("whole");
    const chunks = await drain(
      await createQoderStream(
        makeBody([": keepalive\n", line.slice(0, 20), line.slice(20), DONE]),
      ),
    );
    expect(chunks.map((c) => c.delta)).toEqual(["whole"]);
  });

  test("maps finish_reason to canonical finish reasons", async () => {
    const inner = JSON.stringify({
      choices: [{ delta: { content: "ok" }, finish_reason: "length" }],
    });
    const chunks = await drain(
      await createQoderStream(makeBody([envelope(inner), DONE])),
    );
    expect(chunks.some((c) => c.finishReason === "length")).toBe(true);
  });

  test("correlates streaming tool call fragments", async () => {
    const start = JSON.stringify({
      choices: [
        {
          delta: {
            tool_calls: [
              {
                index: 0,
                id: "call_1",
                type: "function",
                function: { name: "f", arguments: "" },
              },
            ],
          },
        },
      ],
    });
    const frag = JSON.stringify({
      choices: [
        {
          delta: { tool_calls: [{ index: 0, function: { arguments: "{}" } }] },
        },
      ],
    });
    const chunks = await drain(
      await createQoderStream(
        makeBody([envelope(start), envelope(frag), DONE]),
      ),
    );
    expect(chunks.some((c) => c.toolCallStart?.toolCallId === "call_1")).toBe(
      true,
    );
    expect(
      chunks.some(
        (c) =>
          c.toolCallDelta?.toolCallId === "call_1" &&
          c.toolCallDelta.arguments === "{}",
      ),
    ).toBe(true);
  });

  test("maps usage from an inner chunk", async () => {
    const inner = JSON.stringify({
      choices: [],
      usage: { prompt_tokens: 10, completion_tokens: 5 },
    });
    const chunks = await drain(
      await createQoderStream(makeBody([envelope(inner), DONE])),
    );
    expect(
      chunks.some(
        (c) => c.usage?.inputTokens === 10 && c.usage.outputTokens === 5,
      ),
    ).toBe(true);
  });

  test("handles an inner body containing embedded newlines", async () => {
    const inner = '{"choices":[{"delta":{"content":"a\\nb"}}]}';
    const chunks = await drain(
      await createQoderStream(makeBody([envelope(inner), DONE])),
    );
    expect(chunks.some((c) => c.delta === "a\nb")).toBe(true);
  });
});

describe("assembleResponse", () => {
  test("joins deltas into text content", () => {
    const res = assembleResponse([
      { delta: "Hel" },
      { delta: "lo" },
      { delta: "", finishReason: "stop" },
    ]);
    expect(res.message.content).toEqual([{ type: "text", text: "Hello" }]);
    expect(res.finishReason).toBe("stop");
  });

  test("keeps the reasoning", () => {
    const res = assembleResponse([{ reasoning: "hm" }, { delta: "ok" }]);
    expect(res.message.content).toEqual([
      { type: "reasoning", text: "hm" },
      { type: "text", text: "ok" },
    ]);
  });

  test("collects tool calls from start + delta fragments", () => {
    const res = assembleResponse([
      {
        toolCallStart: { toolCallId: "call_1", toolName: "get_weather" },
      },
      { toolCallDelta: { toolCallId: "call_1", arguments: '{"city":' } },
      { toolCallDelta: { toolCallId: "call_1", arguments: '"Jakarta"}' } },
    ]);
    expect(res.message.content).toHaveLength(1);
    const tc = res.message.content[0];
    expect(tc).toMatchObject({ type: "tool_call", name: "get_weather" });
    if (tc?.type === "tool_call") {
      expect(tc.arguments).toEqual({ city: "Jakarta" });
    }
  });
});

describe("qoderAdapter", () => {
  const originalFetch = globalThis.fetch;
  const originalSetTimeout = globalThis.setTimeout;
  afterEach(() => {
    globalThis.fetch = originalFetch;
    globalThis.setTimeout = originalSetTimeout;
  });

  const req: CanonicalRequest = {
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    stream: true,
  };

  interface ChatCall {
    requestId: string;
    body: string;
  }

  /**
   * Stub Qoder: `replies` are served to the chat endpoint in order. Returns the
   * chat calls and the number of PAT exchanges.
   */
  function stubQoder(replies: Response[]) {
    const chats: ChatCall[] = [];
    const counts = { exchanges: 0 };
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      const url = String(input);
      if (url.includes("/jobToken/exchange")) {
        counts.exchanges++;
        return Response.json({
          token: `jt-${counts.exchanges}`,
          expires_in: 3600,
        });
      }
      if (url.includes("/userinfo")) {
        return Response.json({ id: "user-adapter" });
      }
      if (url.includes("/model/list")) {
        return Response.json({ chat: [{ key: "auto" }] });
      }
      const headers = init?.headers as Record<string, string>;
      const payload = headers.Authorization?.split(".")[1] ?? "";
      chats.push({
        requestId: JSON.parse(atob(payload)).requestId,
        body: String(init?.body),
      });
      const reply = replies.shift();
      if (!reply) throw new Error("unexpected chat request");
      return reply;
    }) as typeof fetch;
    return { chats, counts };
  }

  /** Make queue waits (15s and up) instant and record them. */
  function skipQueueWaits(): number[] {
    const waits: number[] = [];
    globalThis.setTimeout = ((fn: () => void, ms?: number) => {
      if (ms === undefined || ms < 20_000 || ms > 60_000) {
        return originalSetTimeout(fn, ms);
      }
      waits.push(ms);
      return originalSetTimeout(fn, 0);
    }) as typeof setTimeout;
    return waits;
  }

  const ok = () => new Response(makeBody([text("hello"), FINISH, USAGE]));
  const failed = (body: string, status = 403) =>
    new Response(makeBody([envelope(body, status)]));
  const stream = (pat: string, retry = {}) =>
    qoderAdapter.sendStream(req, { apiKey: pat }, "auto", undefined, { retry });

  test("every in-place retry signs the same body anew", async () => {
    const { chats } = stubQoder([new Response("busy", { status: 503 }), ok()]);
    await drain(
      await stream("pt-resign", { 503: { attempts: 1, delayMs: 0 } }),
    );
    expect(chats).toHaveLength(2);
    expect(chats[0]?.requestId).not.toBe(chats[1]?.requestId);
    expect(chats[0]?.body).toBe(chats[1]?.body ?? "");
  });

  test("an error envelope before any output rejects sendStream", async () => {
    stubQoder([failed("forbidden")]);
    const err = await rejection(stream("pt-first"));
    expect(err.status).toBe(403);
    expect(classifyError(err)).toBe("auth");
  });

  const quota = JSON.stringify({ code: "112", message: '{"isQueued":true}' });
  const nestedQuota = JSON.stringify({
    message: JSON.stringify({ message: JSON.stringify({ code: 110 }) }),
  });
  test.each([
    ["quota, also with isQueued", quota, 429, "rate_limit"],
    ["quota encoded three times", nestedQuota, 429, "rate_limit"],
    ["pricing link", '{"pricingUrl":"https://x"}', 429, "rate_limit"],
    ["bad signature", '{"code":"101"}', 502, "server_error"],
    ["duplicate request", '{"code":"103"}', 502, "server_error"],
    ["sensitive content", '{"code":"406"}', 400, "request"],
  ])("maps %s by its code, in-stream and as HTTP 403", async (...args) => {
    const [name, body, status, kind] = args;
    stubQoder([failed(body), new Response(body, { status: 403 })]);
    for (let i = 0; i < 2; i++) {
      const err = await rejection(stream(`pt-code-${name}`));
      expect(err.status).toBe(status);
      expect(classifyError(err)).toBe(kind as ReturnType<typeof classifyError>);
      if (status === 429) expect(err.retryAfterMs).toBeGreaterThan(60_000);
    }
  });

  test("a rejected job token is exchanged again, once", async () => {
    const expired = () => failed('{"code":"105","message":"Login expired"}');
    const first = stubQoder([expired(), ok()]);
    const chunks = await drain(await stream("pt-expired"));
    expect(chunks[0]?.delta).toBe("hello");
    expect(first.counts.exchanges).toBe(2);

    const second = stubQoder([expired(), expired()]);
    expect((await rejection(stream("pt-expired"))).status).toBe(401);
    expect(second.chats).toHaveLength(2);
  });

  const queued = JSON.stringify({
    code: "10605",
    message: JSON.stringify({ isQueued: true, retryAfterSeconds: 30 }),
  });

  test("a queued model is waited for and replayed with the same payload", async () => {
    const { chats } = stubQoder([failed(queued), ok()]);
    const waits = skipQueueWaits();
    const res = await qoderAdapter.send(req, { apiKey: "pt-queue" }, "auto");
    expect(res.message.content).toEqual([{ type: "text", text: "hello" }]);
    expect(res.usage).toEqual({ inputTokens: 10, outputTokens: 5 });
    expect(waits).toEqual([30_000]);
    expect(chats[0]?.body).toBe(chats[1]?.body ?? "");
    expect(chats[0]?.requestId).not.toBe(chats[1]?.requestId);
  });

  test("a model that stays queued gives 503 without an account cooldown", async () => {
    stubQoder([failed(queued), failed(queued), failed(queued)]);
    const waits = skipQueueWaits();
    const err = await rejection(stream("pt-queue-long"));
    expect(waits).toEqual([30_000, 30_000]);
    expect(err.status).toBe(503);
    expect(err.retryAfterMs).toBeNull();
    expect(err.message).toContain('model "auto" is queued');
    expect(classifyError(err)).toBe("request");
  });
});
