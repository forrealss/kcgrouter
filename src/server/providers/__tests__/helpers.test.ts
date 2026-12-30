import { afterEach, describe, expect, test } from "bun:test";
import {
  buildOpenAIMessages,
  conversationId,
  fetchJson,
  parseDataUrl,
} from "../helpers";
import type { CanonicalMessage, CanonicalRequest } from "../types";

function request(messages: CanonicalMessage[]): CanonicalRequest {
  return { messages, stream: false };
}

const call = (id: string): CanonicalMessage["content"][number] => ({
  type: "tool_call",
  id,
  name: "read",
  arguments: { path: id },
});

describe("buildOpenAIMessages", () => {
  test("emits every tool result, then the remaining parts in order", () => {
    const messages = buildOpenAIMessages(
      request([
        { role: "assistant", content: [call("a"), call("b")] },
        {
          role: "user",
          content: [
            { type: "tool_result", toolCallId: "a", content: "1" },
            { type: "image", image: "data:image/png;base64,AA" },
            { type: "tool_result", toolCallId: "b", content: "2" },
            { type: "text", text: "go" },
          ],
        },
      ]),
    );
    expect(messages.slice(1)).toEqual([
      { role: "tool", tool_call_id: "a", content: "1" },
      { role: "tool", tool_call_id: "b", content: "2" },
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AA" },
          },
          { type: "text", text: "go" },
        ],
      },
    ]);
  });

  test("a message with nothing to send is left out", () => {
    const messages = [
      { role: "system" as const, content: [] },
      {
        role: "user" as const,
        content: [{ type: "text" as const, text: "a" }],
      },
      {
        role: "assistant" as const,
        content: [{ type: "reasoning" as const, text: "hm" }],
      },
      { role: "user" as const, content: [{ type: "text" as const, text: "" }] },
    ];
    expect(buildOpenAIMessages(request(messages))).toEqual([
      { role: "user", content: "a" },
      { role: "user", content: "" },
    ]);
    expect(
      buildOpenAIMessages(request(messages), { reasoning: "echo" }),
    ).toHaveLength(3);
  });

  test("never puts a user message between tool messages of one turn", () => {
    const messages = buildOpenAIMessages(
      request([
        { role: "assistant", content: [call("a"), call("b")] },
        {
          role: "tool",
          toolCallId: "a",
          content: [
            { type: "tool_result", toolCallId: "a", content: "1" },
            { type: "image", image: "https://x.test/i.png" },
          ],
        },
        {
          role: "tool",
          toolCallId: "b",
          content: [{ type: "tool_result", toolCallId: "b", content: "2" }],
        },
        { role: "assistant", content: [{ type: "text", text: "ok" }] },
      ]),
    ) as { role: string }[];
    expect(messages.map((m) => m.role)).toEqual([
      "assistant",
      "tool",
      "tool",
      "user",
      "assistant",
    ]);
  });

  test("tool call arguments are always valid JSON", () => {
    const args = ["", undefined, '{"a":1}', { a: 1 }].map((value) => {
      const [msg] = buildOpenAIMessages(
        request([
          {
            role: "assistant",
            content: [
              { type: "tool_call", id: "x", name: "f", arguments: value },
            ],
          },
        ]),
      ) as { tool_calls: { function: { arguments: string } }[] }[];
      return msg?.tool_calls[0]?.function.arguments;
    });
    expect(args).toEqual(["{}", "{}", '{"a":1}', '{"a":1}']);
  });

  test("reasoning is only replayed on request, and only for assistants", () => {
    const req = request([
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "assistant",
        content: [{ type: "reasoning", text: "because" }, call("a")],
      },
      { role: "assistant", content: [{ type: "text", text: "done" }] },
      {
        role: "assistant",
        content: [
          { type: "reasoning", text: "(prior reasoning summary unavailable)" },
          { type: "text", text: "echoed" },
        ],
      },
    ]);
    const reasoning = (opts?: Parameters<typeof buildOpenAIMessages>[1]) =>
      (buildOpenAIMessages(req, opts) as { reasoning_content?: string }[]).map(
        (m) => m.reasoning_content,
      );

    const placeholder = "(prior reasoning summary unavailable)";
    expect(reasoning()).toEqual([undefined, undefined, undefined, undefined]);
    expect(reasoning({ reasoning: "echo" })).toEqual([
      undefined,
      "because",
      undefined,
      undefined,
    ]);
    expect(reasoning({ reasoning: "require" })).toEqual([
      undefined,
      "because",
      placeholder,
      placeholder,
    ]);
  });
});

describe("parseDataUrl", () => {
  test("splits base64 data URLs and rejects everything else", () => {
    expect(parseDataUrl("data:image/PNG;base64,AAAA")).toEqual({
      mediaType: "image/png",
      data: "AAAA",
    });
    expect(parseDataUrl("data:image/jpg;base64,AAAA")?.mediaType).toBe(
      "image/jpeg",
    );
    expect(parseDataUrl("https://x.test/a.png")).toBeNull();
  });
});

describe("conversationId", () => {
  const text = (
    role: CanonicalMessage["role"],
    value: string,
  ): CanonicalMessage => ({ role, content: [{ type: "text", text: value }] });
  const first = [text("system", "be nice"), text("user", "hello")];

  test("stays the same as turns are appended", () => {
    const id = conversationId(request(first), "acc_1");
    expect(id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    expect(
      conversationId(
        request([...first, text("assistant", "hey"), text("user", "more")]),
        "acc_1",
      ),
    ).toBe(id);
  });

  test("differs by opening message, system text and account", () => {
    const ids = new Set([
      conversationId(request(first), "acc_1"),
      conversationId(request(first), "acc_2"),
      conversationId(
        request([first[0] as CanonicalMessage, text("user", "x")]),
        "acc_1",
      ),
      conversationId(
        request([text("system", "y"), text("user", "hello")]),
        "acc_1",
      ),
    ]);
    expect(ids.size).toBe(4);
  });

  test("ignores Claude Code's per-request billing block", () => {
    const withChecksum = (cch: string) =>
      conversationId(
        request([
          text("system", `x-anthropic-billing-header: cch=${cch};`),
          ...first,
        ]),
        "acc_1",
      );
    expect(withChecksum("1")).toBe(withChecksum("2"));
  });

  test("is random when there is no user text yet", () => {
    const req = request([text("assistant", "hello")]);
    expect(conversationId(req, "a")).not.toBe(conversationId(req, "a"));
  });
});

describe("fetchJson", () => {
  const originalFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  test("forwards extra headers and the long timeout", async () => {
    let seen: RequestInit & { timeout?: unknown } = {};
    globalThis.fetch = ((_url: string, init: RequestInit) => {
      seen = init;
      return Promise.resolve(Response.json({ ok: true }));
    }) as unknown as typeof fetch;

    await fetchJson("https://x.test", { a: "1" }, {}, "Test", {
      headers: { b: "2" },
      timeoutMs: 600_000,
    });
    expect(seen.headers).toEqual({ a: "1", b: "2" });
    // Bun would otherwise abort after 300 s regardless of our own timer.
    expect(seen.timeout).toBe(false);
  });
});
