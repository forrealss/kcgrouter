import { afterEach, describe, expect, test } from "bun:test";
import type { CanonicalRequest } from "../../types";
import { geminiAdapter } from "../adapter";
import { IMPORTED_HISTORY_SIGNATURE } from "../shared";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const KEY = "AIza-secret";

interface Sent {
  url: string;
  headers: Headers;
  body: Record<string, unknown> & {
    contents: { role: string; parts: Record<string, unknown>[] }[];
    generationConfig?: Record<string, unknown>;
  };
}

/** Sends `req` and returns what went out. */
async function capture(
  req: Partial<CanonicalRequest>,
  model = "gemini-3.8-flash",
  stream = false,
): Promise<Sent> {
  let sent: Sent | undefined;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    sent = {
      url,
      headers: new Headers(init.headers),
      body: JSON.parse(String(init.body)),
    };
    return Response.json({ candidates: [] });
  }) as unknown as typeof fetch;

  const full: CanonicalRequest = {
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    stream,
    ...req,
  };
  const credential = { apiKey: KEY, accountId: "acct_gemini" };
  await geminiAdapter[stream ? "sendStream" : "send"](full, credential, model);
  if (!sent) throw new Error("nothing was sent");
  return sent;
}

describe("gemini request", () => {
  test("the API key travels in a header, never in the URL", async () => {
    for (const stream of [false, true]) {
      const { url, headers } = await capture({}, "gemini-3.8-flash", stream);
      expect(url).not.toContain(KEY);
      expect(url).not.toContain("key=");
      expect(headers.get("x-goog-api-key")).toBe(KEY);
    }
  });

  test("sends nothing the client did not ask for", async () => {
    const { body } = await capture({});
    expect(body).toEqual({
      contents: [{ role: "user", parts: [{ text: "hi" }] }],
    });
  });

  test("tools become cleaned function declarations", async () => {
    const { body } = await capture({
      tools: [
        {
          name: "get weather",
          description: "d",
          parameters: {
            type: "object",
            additionalProperties: false,
            properties: { city: { type: "string", minLength: 1 } },
          },
        },
      ],
    });
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          {
            name: "get_weather",
            description: "d",
            parameters: {
              type: "object",
              properties: { city: { type: "string" } },
            },
          },
        ],
      },
    ]);
    // AUTO is the default; VALIDATED belongs to Antigravity.
    expect(body.toolConfig).toBeUndefined();
  });

  test("parallel tool results share a turn and match their calls", async () => {
    const { body } = await capture({
      messages: [
        { role: "user", content: [{ type: "text", text: "hi" }] },
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "a", name: "one", arguments: "{}" },
            { type: "tool_call", id: "b", name: "two", arguments: "{}" },
          ],
        },
        {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "a", content: "1" }],
        },
        {
          role: "tool",
          content: [{ type: "tool_result", toolCallId: "b", content: "2" }],
        },
      ],
    });
    expect(body.contents).toHaveLength(3);
    expect(body.contents[1]?.parts.map((p) => p.thoughtSignature)).toEqual([
      IMPORTED_HISTORY_SIGNATURE,
      undefined,
    ]);
    expect(body.contents[2]?.parts).toEqual([
      { functionResponse: { id: "a", name: "one", response: { result: "1" } } },
      { functionResponse: { id: "b", name: "two", response: { result: "2" } } },
    ]);
  });

  test("calls and results left unpaired by the history are repaired", async () => {
    const text = (role: "user" | "assistant", value: string) => ({
      role,
      content: [{ type: "text" as const, text: value }],
    });
    const result = (toolCallId: string, content: string) => ({
      role: "tool" as const,
      content: [{ type: "tool_result" as const, toolCallId, content }],
    });
    const { body } = await capture(
      {
        messages: [
          result("gone", "orphan"),
          {
            role: "assistant",
            content: [
              { type: "tool_call", id: "a", name: "one", arguments: "{}" },
              { type: "tool_call", id: "b", name: "two", arguments: "{}" },
            ],
          },
          result("a", "1"),
          text("user", "stop"),
          text("assistant", "ok"),
          result("b", "late"),
        ],
      },
      "gemini-2.5-pro",
    );
    const response = (id: string, name: string, value: string) => ({
      functionResponse: { id, name, response: { result: value } },
    });
    const users = body.contents.filter((c) => c.role === "user");
    expect(users.map((c) => c.parts)).toEqual([
      [{ text: "[Tool Result (gone)]\norphan" }],
      [
        response("b", "two", "(no output)"),
        response("a", "one", "1"),
        { text: "stop" },
      ],
      [{ text: "[Tool Result (b)]\nlate" }],
    ]);
  });

  test("models before Gemini 3 get no signature marker", async () => {
    const { body } = await capture(
      {
        messages: [
          { role: "user", content: [{ type: "text", text: "hi" }] },
          {
            role: "assistant",
            content: [{ type: "tool_call", id: "a", name: "t", arguments: {} }],
          },
        ],
      },
      "gemini-2.5-flash-lite",
    );
    expect(body.contents[1]?.parts[0]?.thoughtSignature).toBeUndefined();
  });

  test("images keep their place next to the text", async () => {
    const { body } = await capture({
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "before" },
            { type: "image", image: "data:image/png;base64,QUJD" },
            { type: "text", text: "after" },
          ],
        },
      ],
    });
    expect(body.contents[0]?.parts).toEqual([
      { text: "before" },
      { inlineData: { mimeType: "image/png", data: "QUJD" } },
      { text: "after" },
    ]);
  });

  test("temperature only goes to models that still use it", async () => {
    const temperature = async (model: string) =>
      (await capture({ temperature: 0.2 }, model)).body.generationConfig
        ?.temperature;
    expect(await temperature("gemini-3.1-pro-preview")).toBe(0.2);
    expect(await temperature("gemini-3.8-flash")).toBeUndefined();
    expect(await temperature("gemini-helium")).toBeUndefined();
  });

  test("limits, stop sequences, effort and tool choice are mapped", async () => {
    const { body } = await capture(
      {
        maxTokens: 128_000,
        stop: ["END"],
        reasoningEffort: "xhigh",
        tools: [{ name: "t" }],
        toolChoice: "required",
      },
      "gemini-4-neon",
    );
    expect(body.generationConfig).toEqual({
      maxOutputTokens: 65_536,
      stopSequences: ["END"],
      thinkingConfig: { thinkingLevel: "xhigh" },
    });
    expect(body.toolConfig).toEqual({ functionCallingConfig: { mode: "ANY" } });
  });

  test("effort is clamped to what the model takes", async () => {
    const level = async (effort: string, model: string) =>
      (await capture({ reasoningEffort: effort }, model)).body.generationConfig
        ?.thinkingConfig as { thinkingLevel: string } | undefined;
    expect((await level("minimal", "gemini-4-carbon"))?.thinkingLevel).toBe(
      "low",
    );
    expect((await level("max", "gemini-4-carbon"))?.thinkingLevel).toBe("high");
    expect(await level("high", "gemini-2.5-pro")).toBeUndefined();
  });
});
