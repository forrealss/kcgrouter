import { afterEach, describe, expect, test } from "bun:test";
import { toCanonical } from "../../../services/format-translator.service";
import { ProviderError } from "../../retry";
import type { CanonicalRequest, CanonicalStreamChunk } from "../../types";
import { anthropicAdapter } from "../adapter";
import { anthropicModels } from "../models";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

const CUSTOM = "https://host.example.com/anthropic";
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

const reply = (extra: Record<string, unknown> = {}) =>
  Response.json({
    content: [{ type: "text", text: "ok" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 2 },
    ...extra,
  });

async function payload(
  model: string,
  extra: Partial<CanonicalRequest> = {},
  baseUrl?: string,
) {
  const calls = mockFetch(() => reply());
  await anthropicAdapter.send(req(extra), cred, model, baseUrl);
  return calls[0]?.body;
}

describe("anthropic URL and headers", () => {
  test("accepts base URLs with and without /v1", async () => {
    const official = "https://api.anthropic.com/v1/messages";
    const custom = `${CUSTOM}/v1/messages`;
    for (const [base, expected] of [
      [undefined, official],
      ["https://api.anthropic.com", official],
      ["https://api.anthropic.com/", official],
      ["https://api.anthropic.com/v1", official],
      ["https://api.anthropic.com/v1/", official],
      ["https://api.anthropic.com/v1/messages", official],
      [CUSTOM, custom],
      [`${CUSTOM}/v1`, custom],
    ] as const) {
      const calls = mockFetch(() => reply());
      await anthropicAdapter.send(req(), cred, "m", base);
      await anthropicAdapter.sendStream(req(), cred, "m", base);
      expect(calls.map((c) => c.url)).toEqual([expected, expected]);
    }
  });

  test("merges extra headers; only send() gets the long timeout", async () => {
    const calls = mockFetch(() => reply());
    const opts = { headers: { "X-Session": "s" } };
    await anthropicAdapter.send(req(), cred, "m", CUSTOM, opts);
    await anthropicAdapter.sendStream(req(), cred, "m", CUSTOM, opts);
    for (const { init } of calls) {
      expect(init.headers).toMatchObject({
        "X-Session": "s",
        "x-api-key": "k",
      });
    }
    expect(calls[0]?.init.timeout).toBe(false);
    expect(calls[1]?.init.timeout).toBeUndefined();
  });
});

describe("anthropic messages", () => {
  async function fromOpenAI(messages: unknown[]) {
    const calls = mockFetch(() => reply());
    const canonical = toCanonical({ model: "m", messages }, "openai");
    await anthropicAdapter.send(canonical, cred, "m");
    return calls[0]?.body;
  }

  test("OpenAI tool messages share one user turn, results first", async () => {
    const call = (id: string, args: string) => ({
      id,
      type: "function",
      function: { name: "f", arguments: args },
    });
    const body = await fromOpenAI([
      { role: "developer", content: "be brief" },
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: "",
        tool_calls: [call("a", '{"x":1}'), call("b", "")],
      },
      {
        role: "tool",
        tool_call_id: "a",
        content: [
          { type: "text", text: "1" },
          { type: "image_url", image_url: { url: "https://x.example/i.png" } },
        ],
      },
      { role: "tool", tool_call_id: "b", content: "2" },
      { role: "user", content: "next" },
    ]);
    expect(body.system).toBe("be brief");
    expect(body.messages).toEqual([
      { role: "user", content: "go" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "a", name: "f", input: { x: 1 } },
          { type: "tool_use", id: "b", name: "f", input: {} },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "a",
            content: "1\n[image attached]",
          },
          { type: "tool_result", tool_use_id: "b", content: "2" },
          {
            type: "image",
            source: { type: "url", url: "https://x.example/i.png" },
          },
          { type: "text", text: "next" },
        ],
      },
    ]);
  });

  test("system blocks stay separate and later ones stay in place", async () => {
    const calls = mockFetch(() => reply());
    const header = "x-anthropic-billing-header: cc_version=2;";
    const canonical = toCanonical(
      {
        model: "m",
        system: [
          { type: "text", text: header },
          { type: "text", text: "You are Claude Code" },
        ],
        messages: [
          { role: "user", content: "go" },
          { role: "system", content: "plan mode is on" },
          { role: "assistant", content: "ok" },
          { role: "system", content: "a.ts changed" },
          { role: "user", content: "next" },
        ],
      },
      "anthropic",
    );
    await anthropicAdapter.send(canonical, cred, "m");
    expect(calls[0]?.body.system).toEqual([
      { type: "text", text: header },
      { type: "text", text: "You are Claude Code" },
    ]);
    const reminder = (text: string) => ({
      type: "text",
      text: `<system-reminder>\n${text}\n</system-reminder>`,
    });
    expect(calls[0]?.body.messages).toEqual([
      {
        role: "user",
        content: [{ type: "text", text: "go" }, reminder("plan mode is on")],
      },
      { role: "assistant", content: "ok" },
      {
        role: "user",
        content: [reminder("a.ts changed"), { type: "text", text: "next" }],
      },
    ]);
  });

  test("sends base64 images in order and skips blank text", async () => {
    const body = await fromOpenAI([
      {
        role: "user",
        content: [
          { type: "text", text: "what is" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,QUJD" },
          },
          { type: "text", text: "" },
          { type: "text", text: "this?" },
        ],
      },
    ]);
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "what is" },
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "QUJD" },
      },
      { type: "text", text: "this?" },
    ]);
  });

  test("keeps is_error on tool results", async () => {
    const body = await payload("m", {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              toolCallId: "a",
              content: "boom",
              isError: true,
            },
          ],
        },
      ],
    });
    expect(body.messages[0].content[0].is_error).toBe(true);
  });
});

describe("anthropic parameters", () => {
  test("temperature only where the model takes it", async () => {
    const sent = async (model: string, temperature: number) =>
      (await payload(model, { temperature })).temperature;
    expect(await sent("claude-opus-5-6", 0.2)).toBeUndefined();
    expect(await sent("claude-opus-4-8", 0.2)).toBeUndefined();
    expect(await sent("claude-fable-5-2", 0.2)).toBeUndefined();
    expect(await sent("claude-mythos-preview", 0.2)).toBeUndefined();
    expect(await sent("claude-haiku-4-5-20251001", 1.5)).toBe(1);
    expect(await sent("claude-sonnet-4-5-20250929", 0)).toBe(0);
    expect(await sent("claude-sonnet-4-20250514", 0)).toBe(0);
    expect(await sent("claude-3-7-sonnet-20250219", 0)).toBe(0);
    expect(await sent("claude-4.5-sonnet", 0)).toBe(0);
    expect(await sent("anthropic/claude-sonnet-4.6", 0.3)).toBe(0.3);
    expect(await sent("glm-5", 1.5)).toBe(1.5);
  });

  test("max_tokens defaults to 64000 on current Claude models only", async () => {
    const sent = async (model: string, maxTokens?: number) =>
      (await payload(model, { maxTokens })).max_tokens;
    expect(await sent("claude-opus-5-6")).toBe(64_000);
    expect(await sent("claude-haiku-4-5-20251001")).toBe(64_000);
    expect(await sent("claude-3-5-haiku-20241022")).toBe(4096);
    expect(await sent("claude-opus-4-20250514")).toBe(4096);
    expect(await sent("glm-5")).toBe(4096);
    expect(await sent("claude-opus-5-6", 100)).toBe(100);
  });

  test("cache_control goes to api.anthropic.com only", async () => {
    const model = "claude-opus-5-6";
    expect((await payload(model)).cache_control).toEqual({ type: "ephemeral" });
    const cacheControl = { type: "ephemeral" as const, ttl: "1h" };
    expect((await payload(model, { cacheControl })).cache_control).toEqual(
      cacheControl,
    );
    const custom = await payload(model, { cacheControl }, CUSTOM);
    expect(custom).not.toHaveProperty("cache_control");
  });

  test("forced tool_choice becomes auto where Claude rejects it", async () => {
    const sent = async (
      model: string,
      toolChoice?: CanonicalRequest["toolChoice"],
    ) => (await payload(model, { tools, toolChoice })).tool_choice;
    expect(await sent("claude-opus-5", "required")).toEqual({ type: "any" });
    expect(await sent("claude-haiku-5-5", { name: "f" })).toEqual({
      type: "tool",
      name: "f",
    });
    for (const model of ["claude-opus-5-6", "claude-fable-5-2"]) {
      expect(await sent(model, "required")).toEqual({ type: "auto" });
      expect(await sent(model, { name: "f" })).toEqual({ type: "auto" });
      expect(await sent(model, "none")).toEqual({ type: "none" });
    }
    expect(await sent("claude-opus-5")).toBeUndefined();
    const noTools = await payload("claude-opus-5", { toolChoice: "auto" });
    expect(noTools).not.toHaveProperty("tool_choice");
  });

  test("effort is clamped per model and omitted where unsupported", async () => {
    const sent = async (model: string, reasoningEffort?: string) =>
      (await payload(model, { reasoningEffort })).output_config?.effort;
    expect(await sent("claude-opus-5-6", "max")).toBe("max");
    expect(await sent("claude-opus-5-6", "minimal")).toBe("low");
    expect(await sent("claude-opus-4-8", "xhigh")).toBe("xhigh");
    expect(await sent("claude-sonnet-4-6", "xhigh")).toBe("high");
    expect(await sent("claude-sonnet-4-6", "max")).toBe("max");
    expect(await sent("claude-haiku-4-5-20251001", "high")).toBeUndefined();
    expect(await sent("glm-5", "high")).toBeUndefined();
    expect(await sent("claude-opus-5-6")).toBeUndefined();
  });

  test("stop sequences are forwarded without blank ones", async () => {
    expect(
      (await payload("m", { stop: ["END", "\n"] })).stop_sequences,
    ).toEqual(["END"]);
    const blank = await payload("m", { stop: ["\n"] });
    expect(blank).not.toHaveProperty("stop_sequences");
  });
});

describe("anthropic send", () => {
  const send = (extra: Record<string, unknown>) => {
    mockFetch(() => reply(extra));
    return anthropicAdapter.send(req(), cred, "m");
  };

  test("counts cached tokens as input", async () => {
    const { usage } = await send({
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 20,
      },
    });
    expect(usage).toEqual({
      inputTokens: 130,
      outputTokens: 5,
      cacheReadTokens: 100,
      cacheWriteTokens: 20,
    });
  });

  test("maps refusals and context-window stops", async () => {
    const refused = await send({
      content: [],
      stop_reason: "refusal",
      stop_details: { type: "refusal", explanation: "Not allowed." },
    });
    expect(refused.finishReason).toBe("content_filter");
    expect(refused.message.content).toEqual([
      { type: "text", text: "Not allowed." },
    ]);
    const full = await send({ stop_reason: "model_context_window_exceeded" });
    expect(full.finishReason).toBe("length");
  });

  test("returns thinking as reasoning", async () => {
    const { message } = await send({
      content: [
        { type: "thinking", thinking: "hmm" },
        { type: "text", text: "ok" },
      ],
    });
    expect(message.content).toEqual([
      { type: "reasoning", text: "hmm" },
      { type: "text", text: "ok" },
    ]);
  });

  test("a 200 with an error body rejects with its status", async () => {
    mockFetch(() =>
      Response.json({
        type: "error",
        error: { type: "rate_limit_error", message: "slow down" },
      }),
    );
    const err = await anthropicAdapter
      .send(req(), cred, "m")
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ProviderError);
    expect((err as ProviderError).status).toBe(429);
  });
});

describe("anthropic sendStream", () => {
  async function collect(events: Record<string, unknown>[]) {
    const body = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
    mockFetch(() => new Response(body));
    const chunks: CanonicalStreamChunk[] = [];
    const stream = await anthropicAdapter.sendStream(req(), cred, "m");
    try {
      for await (const chunk of stream) chunks.push(chunk);
      return { chunks, error: undefined };
    } catch (error) {
      return { chunks, error };
    }
  }

  const start = (usage: Record<string, number>) => ({
    type: "message_start",
    message: { usage },
  });
  const text = (value: string) => ({
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: value },
  });
  const stop = (
    delta: Record<string, unknown>,
    usage: Record<string, number | null> = { output_tokens: 7 },
  ) => ({ type: "message_delta", delta, usage });

  test("adds cache tokens from message_start", async () => {
    const { chunks } = await collect([
      start({
        input_tokens: 10,
        output_tokens: 1,
        cache_read_input_tokens: 100,
        cache_creation_input_tokens: 0,
      }),
      text("a"),
      stop({ stop_reason: "end_turn" }),
      { type: "message_stop" },
    ]);
    expect(chunks).toEqual([
      { delta: "a" },
      { delta: "", finishReason: "stop" },
      {
        delta: "",
        usage: { inputTokens: 110, outputTokens: 7, cacheReadTokens: 100 },
      },
    ]);
  });

  test("prefers message_delta counts, but not zero or null ones", async () => {
    const { chunks } = await collect([
      start({ input_tokens: 10, cache_creation_input_tokens: 5 }),
      stop(
        { stop_reason: "end_turn" },
        {
          input_tokens: 12,
          cache_creation_input_tokens: null,
          cache_read_input_tokens: 30,
          output_tokens: 7,
        },
      ),
    ]);
    expect(chunks.at(-1)?.usage).toEqual({
      inputTokens: 47,
      outputTokens: 7,
      cacheReadTokens: 30,
      cacheWriteTokens: 5,
    });
  });

  test("an error event fails the stream after the text before it", async () => {
    const { chunks, error } = await collect([
      start({ input_tokens: 1 }),
      text("par"),
      {
        type: "error",
        error: { type: "overloaded_error", message: "Overloaded" },
      },
    ]);
    expect(chunks).toEqual([{ delta: "par" }]);
    expect((error as ProviderError).status).toBe(529);
  });

  test("explains a refusal only when nothing was written", async () => {
    const refusal = {
      stop_reason: "refusal",
      stop_details: { explanation: "Not allowed." },
    };
    const empty = await collect([stop(refusal)]);
    expect(empty.chunks.slice(0, 2)).toEqual([
      { delta: "Not allowed." },
      { delta: "", finishReason: "content_filter" },
    ]);
    const partial = await collect([text("a"), stop(refusal)]);
    expect(partial.chunks.slice(0, 2)).toEqual([
      { delta: "a" },
      { delta: "", finishReason: "content_filter" },
    ]);
  });

  test("maps the context-window stop to length", async () => {
    const { chunks } = await collect([
      stop({ stop_reason: "model_context_window_exceeded" }),
    ]);
    expect(chunks[0]?.finishReason).toBe("length");
  });
});

test("the catalog has no retired Claude models", () => {
  const ids = anthropicModels.map((m) => m.id);
  const retired = /claude-(3|(opus|sonnet|haiku)-4-2|opus-4-[15])/;
  expect(ids.filter((id) => retired.test(id))).toEqual([]);
  expect(new Set(ids).size).toBe(ids.length);
});
