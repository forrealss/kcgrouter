import { afterEach, describe, expect, test } from "bun:test";
import { toCanonical } from "../../../services/format-translator.service";
import { ProviderError } from "../../retry";
import type { CanonicalRequest, CanonicalStreamChunk } from "../../types";
import { openaiAdapter } from "../adapter";
import { openaiModels } from "../models";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const CUSTOM = "https://llm.example.com/v1";
const cred = { apiKey: "k" };
const req = (extra: Partial<CanonicalRequest> = {}): CanonicalRequest => ({
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  stream: false,
  ...extra,
});
const tools = [{ name: "f", parameters: { type: "object" } }];

interface Captured {
  url: string;
  init: RequestInit & { timeout?: unknown };
  // biome-ignore lint/suspicious/noExplicitAny: asserted field by field
  body: any;
}

function mockFetch(respond: () => Response): Captured[] {
  const calls: Captured[] = [];
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls.push({ url, init, body: JSON.parse(String(init.body)) });
    return respond();
  }) as unknown as typeof fetch;
  return calls;
}

const ok = (message: unknown = { content: "ok" }, finish_reason = "stop") =>
  Response.json({
    choices: [{ message, finish_reason }],
    usage: { prompt_tokens: 3, completion_tokens: 2 },
  });

/** The body sent for `model`; undefined base URL means api.openai.com. */
async function payload(
  model: string,
  extra: Partial<CanonicalRequest> = {},
  baseUrl?: string,
) {
  const calls = mockFetch(() => ok());
  await openaiAdapter.send(req(extra), cred, model, baseUrl);
  return calls[0]?.body;
}

describe("openai request limits and sampling", () => {
  test("api.openai.com gets max_completion_tokens, other hosts max_tokens", async () => {
    for (const base of [
      undefined,
      "https://api.openai.com/v1/",
      "https://eu.api.openai.com/v1",
    ]) {
      const body = await payload("gpt-6-luna", { maxTokens: 77 }, base);
      expect(body.max_completion_tokens).toBe(77);
      expect(body).not.toHaveProperty("max_tokens");
    }
    for (const base of [CUSTOM, "https://api.openai.com.example.com/v1"]) {
      const body = await payload("gpt-6-luna", { maxTokens: 77 }, base);
      expect(body.max_tokens).toBe(77);
      expect(body).not.toHaveProperty("max_completion_tokens");
    }
  });

  test("tools force effort none where Chat Completions requires it", async () => {
    for (const model of ["gpt-5.6-sol", "gpt-6-luna", "gpt-5.4-mini"]) {
      const body = await payload(model, {
        tools,
        temperature: 0.2,
        reasoningEffort: "high",
      });
      expect(body.reasoning_effort).toBe("none");
      expect(body.temperature).toBe(0.2);
    }
    // Rejects "none": left for OpenAI to answer.
    const astra = await payload("gpt-6.3-astra", { tools });
    expect(astra).not.toHaveProperty("reasoning_effort");
  });

  test("temperature is sent only when the model is not reasoning", async () => {
    const temperature = 0.2;
    for (const model of ["gpt-6.3-astra", "gpt-5.5", "gpt-5-mini", "o3"]) {
      const body = await payload(model, { temperature });
      expect(body).not.toHaveProperty("temperature");
      expect(body).not.toHaveProperty("reasoning_effort");
    }
    expect((await payload("gpt-5.4", { temperature })).temperature).toBe(0.2);
    expect((await payload("gpt-4.1", { temperature })).temperature).toBe(0.2);
    const thinking = await payload("gpt-5.4", {
      temperature,
      reasoningEffort: "low",
    });
    expect(thinking).not.toHaveProperty("temperature");
  });

  test("effort is clamped to what the model accepts", async () => {
    const effort = async (model: string, reasoningEffort: string) =>
      (await payload(model, { reasoningEffort })).reasoning_effort;
    expect(await effort("gpt-6-sol", "medium")).toBe("medium");
    expect(await effort("gpt-6-sol", "max")).toBe("xhigh");
    expect(await effort("o3", "xhigh")).toBe("high");
    expect(await effort("gpt-5.6-luna", "minimal")).toBe("low");
    expect(await effort("gpt-5.6-luna", "none")).toBe("none");
    expect(await effort("gpt-6.2-sol", "none")).toBe("low");
    expect(await effort("gpt-6-sol", "bogus")).toBeUndefined();
    expect(await effort("gpt-4.1", "high")).toBeUndefined();
  });

  test("a custom host is not subject to OpenAI's model rules", async () => {
    const body = await payload(
      "gpt-5.6-sol",
      { tools, temperature: 0.2, stop: ["END"], reasoningEffort: "high" },
      CUSTOM,
    );
    expect(body.temperature).toBe(0.2);
    expect(body.stop).toEqual(["END"]);
    // Unknown to many compatible servers, which answer 400.
    expect(body).not.toHaveProperty("reasoning_effort");
  });

  test("stop is left out for OpenAI reasoning models", async () => {
    const stop = ["END"];
    expect((await payload("gpt-4.1", { stop })).stop).toEqual(stop);
    expect(await payload("gpt-6-luna", { stop })).not.toHaveProperty("stop");
  });

  test("tool_choice is mapped, and omitted when unset or without tools", async () => {
    const choice = async (toolChoice?: CanonicalRequest["toolChoice"]) =>
      (await payload("m", { tools, toolChoice }, CUSTOM)).tool_choice;
    expect(await choice("required")).toBe("required");
    expect(await choice({ name: "f" })).toEqual({
      type: "function",
      function: { name: "f" },
    });
    expect(await choice()).toBeUndefined();
    const noTools = await payload("m", { toolChoice: "auto" }, CUSTOM);
    expect(noTools).not.toHaveProperty("tool_choice");
  });
});

describe("openai messages", () => {
  test("keeps parallel tool results, their text and images", async () => {
    const canonical = toCanonical(
      {
        model: "m",
        max_tokens: 10,
        messages: [
          {
            role: "assistant",
            content: [
              { type: "tool_use", id: "a", name: "f", input: {} },
              { type: "tool_use", id: "b", name: "f", input: {} },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", tool_use_id: "a", content: "1" },
              { type: "tool_result", tool_use_id: "b", content: "2" },
              { type: "text", text: "and then" },
              {
                type: "image",
                source: { type: "base64", media_type: "image/png", data: "QQ" },
              },
            ],
          },
        ],
      },
      "anthropic",
    );
    const calls = mockFetch(() => ok());
    await openaiAdapter.send(canonical, cred, "m", CUSTOM);
    expect(calls[0]?.body.messages.slice(1)).toEqual([
      { role: "tool", tool_call_id: "a", content: "1" },
      { role: "tool", tool_call_id: "b", content: "2" },
      {
        role: "user",
        content: [
          { type: "text", text: "and then" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,QQ" },
          },
        ],
      },
    ]);
  });
});

describe("openai send", () => {
  test("waits longer than Bun's own fetch timeout; streams do not", async () => {
    const calls = mockFetch(() => ok());
    await openaiAdapter.send(req(), cred, "m", CUSTOM);
    await openaiAdapter.sendStream(req(), cred, "m", CUSTOM);
    expect(calls[0]?.init.timeout).toBe(false);
    expect(calls[1]?.init.timeout).toBeUndefined();
  });

  test("maps refusals, content filters and reasoning", async () => {
    mockFetch(() => ok({ content: null, refusal: "I can't" }));
    const refused = await openaiAdapter.send(req(), cred, "m");
    expect(refused.message.content).toEqual([
      { type: "text", text: "I can't" },
    ]);

    mockFetch(() =>
      ok({ content: "x", reasoning_content: "hmm" }, "content_filter"),
    );
    const filtered = await openaiAdapter.send(req(), cred, "m");
    expect(filtered.finishReason).toBe("content_filter");
    expect(filtered.message.content).toEqual([
      { type: "reasoning", text: "hmm" },
      { type: "text", text: "x" },
    ]);
  });

  test("a 200 with an error body rejects with its status", async () => {
    mockFetch(() =>
      Response.json({ error: { message: "slow down", code: 429 } }),
    );
    const err = await openaiAdapter
      .send(req(), cred, "m", CUSTOM)
      .catch((e) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.status).toBe(429);
  });
});

describe("openai sendStream", () => {
  /** Sends one event per read; `hang` keeps the socket open afterwards. */
  function mockStream(events: unknown[], hang = false) {
    const lines = events.map(
      (e) => `data: ${typeof e === "string" ? e : JSON.stringify(e)}\n\n`,
    );
    return mockFetch(
      () =>
        new Response(
          new ReadableStream({
            async pull(controller) {
              await Bun.sleep(1);
              const line = lines.shift();
              if (line) controller.enqueue(new TextEncoder().encode(line));
              else if (hang) await new Promise(() => {});
              else controller.close();
            },
          }),
        ),
    );
  }

  async function collect() {
    const chunks: CanonicalStreamChunk[] = [];
    const stream = await openaiAdapter.sendStream(req(), cred, "m", CUSTOM);
    try {
      for await (const chunk of stream) chunks.push(chunk);
      return { chunks, error: undefined };
    } catch (error) {
      return { chunks, error };
    }
  }

  const content = (delta: unknown, finish_reason: string | null = null) => ({
    choices: [{ delta, finish_reason }],
  });

  test("ends at [DONE] while the host keeps the socket open", async () => {
    const calls = mockStream(
      [
        content({ role: "assistant", content: "" }),
        content({ content: " a " }),
        content({}, "stop"),
        { choices: [], usage: { prompt_tokens: 5, completion_tokens: 6 } },
        "[DONE]",
      ],
      true,
    );
    const { chunks, error } = await collect();
    expect(error).toBeUndefined();
    expect(chunks).toEqual([
      { delta: " a " },
      { finishReason: "stop" },
      { usage: { inputTokens: 5, outputTokens: 6 } },
    ]);
    expect(calls[0]?.body.stream_options).toEqual({ include_usage: true });
  }, 2000);

  test("correlates tool call fragments by index, also with empty ids", async () => {
    const call = (index: number, id: string | undefined, fn: unknown) =>
      content({ tool_calls: [{ index, id, function: fn }] });
    mockStream([
      call(0, "a", { name: "f", arguments: "" }),
      call(1, "b", { name: "g", arguments: "" }),
      call(0, "", { arguments: '{"x"' }),
      call(1, undefined, { arguments: "{}" }),
      call(0, undefined, { arguments: ":1}" }),
      content({}, "tool_calls"),
    ]);
    const { chunks } = await collect();
    expect(chunks).toEqual([
      { toolCallStart: { toolCallId: "a", toolName: "f" } },
      { toolCallStart: { toolCallId: "b", toolName: "g" } },
      { toolCallDelta: { toolCallId: "a", arguments: '{"x"' } },
      { toolCallDelta: { toolCallId: "b", arguments: "{}" } },
      { toolCallDelta: { toolCallId: "a", arguments: ":1}" } },
      { finishReason: "tool_call" },
    ]);
  });

  test.each([0, undefined])(
    "parallel calls that all have index %p stay separate",
    async (index) => {
      const call = (id: string, fn: unknown) =>
        content({ tool_calls: [{ index, id, function: fn }] });
      mockStream([
        call("a", { name: "f", arguments: "{" }),
        call("a", { name: "f", arguments: "}" }),
        call("b", { name: "g", arguments: "[" }),
        call("", { arguments: "]" }),
      ]);
      const { chunks } = await collect();
      expect(chunks).toEqual([
        { toolCallStart: { toolCallId: "a", toolName: "f" } },
        { toolCallDelta: { toolCallId: "a", arguments: "{" } },
        { toolCallDelta: { toolCallId: "a", arguments: "}" } },
        { toolCallStart: { toolCallId: "b", toolName: "g" } },
        { toolCallDelta: { toolCallId: "b", arguments: "[" } },
        { toolCallDelta: { toolCallId: "b", arguments: "]" } },
      ]);
    },
  );

  test("an error event fails the stream after the text before it", async () => {
    mockStream([
      content({ content: "par" }),
      "{broken",
      { error: { message: "busy", type: "overloaded_error" } },
      content({ content: "never" }),
    ]);
    const { chunks, error } = await collect();
    expect(chunks).toEqual([{ delta: "par" }]);
    expect((error as ProviderError).status).toBe(529);
  });

  test("streams refusal text and the content_filter reason", async () => {
    mockStream([content({ refusal: "No." }), content({}, "content_filter")]);
    const { chunks } = await collect();
    expect(chunks).toEqual([
      { delta: "No." },
      { finishReason: "content_filter" },
    ]);
  });
});

test("the catalog has no retired OpenAI models", () => {
  const retired = /^(gpt-4|o[134]|gpt-5\.1$|gpt-5\.3-codex|gpt-5\.4-nano)/;
  const ids = openaiModels.map((m) => m.id);
  expect(ids.filter((id) => retired.test(id))).toEqual([]);
  expect(new Set(ids).size).toBe(ids.length);
});
