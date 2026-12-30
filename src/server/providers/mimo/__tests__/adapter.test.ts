import { afterEach, describe, expect, test } from "bun:test";
import type { CanonicalRequest, CanonicalStreamChunk } from "../../types";
import { mimoAdapter } from "../adapter";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const PLACEHOLDER = "(prior reasoning summary unavailable)";
const credential = { apiKey: "test-key" };
const userOnly: CanonicalRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  stream: false,
};

interface Captured {
  url: string;
  init: RequestInit & { timeout?: unknown };
  body: Record<string, unknown> & { messages: Record<string, unknown>[] };
}

/** Serves `chunks` as separate network reads; `open` never closes the socket. */
function stubFetch(chunks: string[], open = false): Captured[] {
  const calls: Captured[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const c of chunks) controller.enqueue(Buffer.from(c));
          if (!open) controller.close();
        },
      }),
    );
  }) as unknown as typeof fetch;
  return calls;
}

const sse = (value: unknown) => `data: ${JSON.stringify(value)}\n\n`;
const delta = (d: unknown, finish_reason: string | null = null) =>
  sse({ choices: [{ delta: d, finish_reason }] });
const reply = (message: unknown, finish_reason = "stop", extra = {}) =>
  JSON.stringify({ choices: [{ message, finish_reason }], ...extra });

async function sentBody(req: Partial<CanonicalRequest>) {
  const calls = stubFetch([reply({ content: "ok" })]);
  await mimoAdapter.send({ ...userOnly, ...req }, credential, "mimo-v2.6-pro");
  const call = calls[0];
  if (!call) throw new Error("adapter did not issue a fetch");
  return call.body;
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

const stream = () =>
  mimoAdapter.sendStream(
    { ...userOnly, stream: true },
    credential,
    "mimo-v2.6-pro",
  );

describe("mimoAdapter request", () => {
  test("sends max_completion_tokens within the documented range", async () => {
    const body = await sentBody({ maxTokens: 500_000 });
    expect(body.max_completion_tokens).toBe(131_072);
    expect(body).not.toHaveProperty("max_tokens");

    expect((await sentBody({ maxTokens: 50 })).max_completion_tokens).toBe(50);
    for (const maxTokens of [undefined, 0]) {
      expect(await sentBody({ maxTokens })).not.toHaveProperty(
        "max_completion_tokens",
      );
    }
  });

  test("clamps temperature to 1.5 and forwards stop sequences", async () => {
    expect((await sentBody({ temperature: 2 })).temperature).toBe(1.5);
    expect((await sentBody({ temperature: 0 })).temperature).toBe(0);
    expect(await sentBody({})).not.toHaveProperty("temperature");
    expect((await sentBody({ stop: ["END"] })).stop).toEqual(["END"]);
  });

  test("replays reasoning_content on every assistant turn", async () => {
    const { messages } = await sentBody({
      messages: [
        { role: "system", content: [{ type: "text", text: "sys" }] },
        ...userOnly.messages,
        {
          role: "assistant",
          content: [
            { type: "reasoning", text: "look it up" },
            { type: "tool_call", id: "t1", name: "Read", arguments: {} },
          ],
        },
        {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "t1", content: "r" }],
        },
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "t2", name: "Read", arguments: {} },
          ],
        },
        {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "t2", content: "r" }],
        },
        { role: "assistant", content: [{ type: "text", text: "done" }] },
        ...userOnly.messages,
      ],
    });

    expect(messages.map((m) => [m.role, m.reasoning_content])).toEqual([
      ["system", undefined],
      ["user", undefined],
      ["assistant", "look it up"],
      ["tool", undefined],
      ["assistant", PLACEHOLDER],
      ["tool", undefined],
      ["assistant", PLACEHOLDER],
      ["user", undefined],
    ]);
  });

  test("merges a later system message into the first one", async () => {
    const system = (text: string) => ({
      role: "system" as const,
      content: [{ type: "text" as const, text }],
    });
    const { messages } = await sentBody({
      messages: [system("one"), ...userOnly.messages, system("two")],
    });
    expect(messages).toEqual([
      { role: "system", content: "one\ntwo" },
      { role: "user", content: "hi" },
    ]);
  });

  test("gives long generations more than Bun's own fetch timeout", async () => {
    const calls = stubFetch([reply({ content: "ok" })]);
    await mimoAdapter.send(userOnly, credential, "m");
    await stream();
    expect(calls.map((c) => c.init.timeout)).toEqual([false, false]);
  });
});

describe("mimoAdapter response", () => {
  test("parses reasoning, tool calls, cached usage and truncation", async () => {
    stubFetch([
      reply(
        {
          content: "text",
          reasoning_content: "why",
          tool_calls: [
            { id: "t1", function: { name: "Read", arguments: '{"a":1}' } },
          ],
        },
        "repetition_truncation",
        {
          usage: {
            prompt_tokens: 10,
            completion_tokens: 2,
            prompt_tokens_details: { cached_tokens: 7 },
          },
        },
      ),
    ]);
    const res = await mimoAdapter.send(userOnly, credential, "m");
    expect(res).toEqual({
      message: {
        role: "assistant",
        content: [
          { type: "reasoning", text: "why" },
          { type: "text", text: "text" },
          { type: "tool_call", id: "t1", name: "Read", arguments: { a: 1 } },
        ],
      },
      usage: { inputTokens: 10, outputTokens: 2, cacheReadTokens: 7 },
      finishReason: "length",
    });
  });

  test("streams deltas verbatim, tool fragments and late usage", async () => {
    stubFetch([
      delta({ reasoning_content: "hm" }),
      delta({ content: "a" }),
      delta({ content: " " }),
      "data: {not json\n\n",
      delta({
        tool_calls: [{ index: 0, id: "t1", function: { name: "Read" } }],
      }),
      delta({
        tool_calls: [{ index: 0, id: "", function: { arguments: "{}" } }],
      }),
      delta({}, "repetition_truncation"),
      sse({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 4 } }),
      "data: [DONE]\n\n",
    ]);
    const { chunks, error } = await drain(await stream());
    expect(error).toBeUndefined();
    expect(chunks).toEqual([
      { reasoning: "hm" },
      { delta: "a" },
      { delta: " " },
      { toolCallStart: { toolCallId: "t1", toolName: "Read" } },
      { toolCallDelta: { toolCallId: "t1", arguments: "{}" } },
      { finishReason: "length" },
      { usage: { inputTokens: 3, outputTokens: 4 } },
    ]);
  });

  test("ends at [DONE] although the socket stays open", async () => {
    stubFetch([delta({ content: "a" }, "stop"), "data: [DONE]\n\n"], true);
    const { chunks } = await drain(await stream());
    expect(chunks).toEqual([{ delta: "a" }, { finishReason: "stop" }]);
  });

  test("a content filter stop is not reported as a clean finish", async () => {
    stubFetch([delta({}, "content_filter")]);
    const { chunks } = await drain(await stream());
    expect(chunks).toEqual([{ finishReason: "content_filter" }]);
  });
});

describe("mimoAdapter in-band errors", () => {
  const error = { message: "busy", code: 503 };

  test("an error frame rejects after the text before it", async () => {
    stubFetch([sse({ error })]);
    const first = await drain(await stream());
    expect(first.chunks).toEqual([]);
    expect(first.error).toMatchObject({ status: 503 });

    stubFetch([delta({ content: "part" }) + sse({ error })]);
    const later = await drain(await stream());
    expect(later.chunks).toEqual([{ delta: "part" }]);
    expect(String(later.error)).toContain("MiMo API error 503: busy");
  });

  test("a 200 body without choices throws", async () => {
    stubFetch([JSON.stringify({ error })]);
    await expect(mimoAdapter.send(userOnly, credential, "m")).rejects.toThrow(
      "MiMo API error 503: busy",
    );
    stubFetch(["{}"]);
    await expect(mimoAdapter.send(userOnly, credential, "m")).rejects.toThrow(
      "MiMo API error 502",
    );
  });
});
