import { afterEach, describe, expect, test } from "bun:test";
import { antigravityAdapter } from "../../antigravity/adapter";
import { classifyError } from "../../retry";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../../types";
import { geminiAdapter } from "../adapter";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const req: CanonicalRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  stream: false,
  tools: [{ name: "read file" }],
};
const model = "gemini-3.8-flash-low";

const candidate = (finishReason?: string, ...parts: unknown[]) => ({
  candidates: [{ content: { parts }, finishReason }],
});
const readFile = {
  functionCall: { id: "up-1", name: "read_file", args: { path: "/x" } },
  thoughtSignature: "sig",
};

// Both Google transports read answers through the same code; Cloud Code wraps
// each body in `response`.
const transports: [string, ProviderAdapter, (body: unknown) => unknown][] = [
  ["gemini", geminiAdapter, (body) => body],
  ["antigravity", antigravityAdapter, (response) => ({ response })],
];

describe.each(transports)("%s answers", (name, adapter, wrap) => {
  const credential = {
    apiKey: "k",
    accountId: `acct_${name}`,
    projectId: "p",
  };

  function send(body: unknown): Promise<CanonicalResponse> {
    globalThis.fetch = (async () =>
      Response.json(wrap(body))) as unknown as typeof fetch;
    return adapter.send(req, credential, model);
  }

  async function stream(...events: unknown[]): Promise<CanonicalStreamChunk[]> {
    const sse = events
      .map((event) => `data: ${JSON.stringify(wrap(event))}\n\n`)
      .join("");
    globalThis.fetch = (async () =>
      new Response(sse)) as unknown as typeof fetch;
    return Array.fromAsync(await adapter.sendStream(req, credential, model));
  }

  const finishOf = (chunks: CanonicalStreamChunk[]) =>
    chunks.find((c) => c.finishReason)?.finishReason;

  test("tool calls keep the upstream id and get the client's name back", async () => {
    const res = await send(candidate("STOP", readFile));
    expect(res.finishReason).toBe("tool_call");
    expect(res.message.content).toEqual([
      {
        type: "tool_call",
        id: "up-1",
        name: "read file",
        arguments: { path: "/x" },
        thoughtSignature: "sig",
      },
    ]);

    // The finish reason may come in a later event than the call.
    const chunks = await stream(candidate(undefined, readFile), {
      candidates: [{ finishReason: "STOP" }],
    });
    expect(chunks.find((c) => c.toolCallStart)?.toolCallStart).toEqual({
      toolCallId: "up-1",
      toolName: "read file",
      thoughtSignature: "sig",
    });
    expect(finishOf(chunks)).toBe("tool_call");
  });

  test("a returned signature is replayed on the next request", async () => {
    await stream(candidate("STOP", readFile));

    let body = "";
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      body = String(init.body);
      return Response.json(wrap(candidate("STOP", { text: "done" })));
    }) as unknown as typeof fetch;
    await adapter.send(
      {
        ...req,
        messages: [
          ...req.messages,
          {
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "up-1",
                name: "read file",
                arguments: "{}",
              },
            ],
          },
          {
            role: "tool",
            content: [
              { type: "tool_result", toolCallId: "up-1", content: "ok" },
            ],
          },
        ],
      },
      credential,
      model,
    );
    expect(body).toContain('"thoughtSignature":"sig"');
  });

  test("a call sent again under the same id counts once", async () => {
    const chunks = await stream(
      candidate(undefined, readFile),
      candidate(undefined, readFile),
      candidate("STOP"),
    );
    expect(chunks.filter((c) => c.toolCallStart)).toHaveLength(1);
    expect(chunks.filter((c) => c.toolCallDelta)).toHaveLength(1);
  });

  test("calls without an upstream id get distinct ones", async () => {
    const { content } = (
      await send(
        candidate(
          "STOP",
          { functionCall: { name: "a" } },
          { functionCall: { name: "a" } },
        ),
      )
    ).message;
    const ids = content.map((p) => (p.type === "tool_call" ? p.id : ""));
    expect(new Set(ids).size).toBe(2);
    expect(ids.every((id) => id.startsWith("fc_"))).toBe(true);
  });

  test.each([
    ["STOP", "stop"],
    ["MAX_TOKENS", "length"],
    ["CONTINUATION", "length"],
    ["SAFETY", "content_filter"],
    ["SPII", "content_filter"],
  ])("%s means %s", async (reason, expected) => {
    const body = candidate(reason, { text: "x" });
    expect((await send(body)).finishReason).toBe(
      expected as CanonicalResponse["finishReason"],
    );
    expect(finishOf(await stream(body))).toBe(
      expected as CanonicalResponse["finishReason"],
    );
  });

  test("a blocked prompt is a content_filter, not an empty success", async () => {
    const body = { promptFeedback: { blockReason: "PROHIBITED_CONTENT" } };
    expect((await send(body)).finishReason).toBe("content_filter");
    expect(finishOf(await stream(body))).toBe("content_filter");
  });

  test("a malformed tool call fails without blaming the account", async () => {
    const body = candidate("MALFORMED_FUNCTION_CALL");
    for (const attempt of [send(body), stream(body)]) {
      const error = await attempt.then(
        () => null,
        (err) => err,
      );
      expect(error?.message).toContain("MALFORMED_FUNCTION_CALL");
      expect(classifyError(error)).toBe("request");
    }
  });

  test("an error inside a 200 stream is thrown with its status", async () => {
    const error = { code: 429, message: "Resource exhausted" };
    const attempt = stream(candidate(undefined, { text: "par" }), { error });
    await expect(attempt).rejects.toMatchObject({ status: 429 });
  });

  test("usage counts thinking and survives partial snapshots", async () => {
    const usage = async (usageMetadata: unknown) =>
      (await send({ ...candidate("STOP", { text: "x" }), usageMetadata }))
        .usage;
    expect(
      await usage({
        promptTokenCount: 10,
        candidatesTokenCount: 5,
        thoughtsTokenCount: 20,
        cachedContentTokenCount: 4,
      }),
    ).toEqual({ inputTokens: 10, outputTokens: 25, cacheReadTokens: 4 });
    expect(
      await usage({
        promptTokenCount: 10,
        thoughtsTokenCount: 20,
        totalTokenCount: 35,
      }),
    ).toEqual({ inputTokens: 10, outputTokens: 25 });

    const chunks = await stream(
      { usageMetadata: { promptTokenCount: 10, thoughtsTokenCount: 20 } },
      { usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 5 } },
    );
    expect(chunks.at(-1)?.usage).toEqual({ inputTokens: 10, outputTokens: 25 });
  });
});
