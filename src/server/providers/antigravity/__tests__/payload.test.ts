import { describe, expect, test } from "bun:test";
import { runMigrations } from "../../../../db/migrations";
import {
  clearThoughtSignatureMemory,
  createGeminiContext,
  type GeminiContent,
  getThoughtSignature,
  IMPORTED_HISTORY_SIGNATURE,
  sanitizeFunctionName,
  storeThoughtSignature,
} from "../../gemini/shared";
import type { CanonicalMessage, CanonicalRequest } from "../../types";
import { resolveWireModel } from "../models";
import {
  buildAntigravityPayload,
  buildRequestId,
  DEFAULT_MAX_OUTPUT_TOKENS,
} from "../payload";
import {
  cleanJSONSchemaForAntigravity,
  defaultParameterSchema,
} from "../schema";

function baseRequest(
  overrides: Partial<CanonicalRequest> = {},
): CanonicalRequest {
  return {
    messages: [
      {
        role: "user",
        content: [{ type: "text", text: "hello" }],
      },
    ],
    stream: false,
    ...overrides,
  };
}

interface WireRequest {
  contents: GeminiContent[];
  systemInstruction?: GeminiContent;
  sessionId: string;
  generationConfig?: Record<string, unknown>;
  tools?: { functionDeclarations: Record<string, unknown>[] }[];
  toolConfig?: { functionCallingConfig: Record<string, unknown> };
}

/** The payload as the adapter builds it for account `accountId`. */
function payloadFor(
  req: CanonicalRequest,
  model = "m",
  accountId = "k",
): Record<string, unknown> & { request: WireRequest } {
  const ctx = createGeminiContext(
    "Antigravity",
    req,
    { apiKey: "token", accountId },
    resolveWireModel(model),
  );
  return buildAntigravityPayload(req, model, ctx, "proj-1") as Record<
    string,
    unknown
  > & { request: WireRequest };
}

const user = (text: string): CanonicalMessage => ({
  role: "user",
  content: [{ type: "text", text }],
});
const assistant = (text: string): CanonicalMessage => ({
  role: "assistant",
  content: [{ type: "text", text }],
});
const call = (id: string, name = "read_file"): CanonicalMessage => ({
  role: "assistant",
  content: [{ type: "tool_call", id, name, arguments: "{}" }],
});
const result = (toolCallId: string, content = "ok"): CanonicalMessage => ({
  role: "tool",
  content: [{ type: "tool_result", toolCallId, content }],
});

/** Every functionCall part of the payload, in order. */
const callParts = (payload: { request: WireRequest }) =>
  payload.request.contents
    .flatMap((c) => c.parts)
    .filter((p) => p.functionCall);

describe("sanitizeFunctionName", () => {
  test("keeps valid Gemini tool names untouched", () => {
    expect(sanitizeFunctionName("read_file")).toBe("read_file");
    expect(sanitizeFunctionName("mcp_tool.call-1")).toBe("mcp_tool.call-1");
  });

  test("replaces invalid characters and fixes a leading digit", () => {
    expect(sanitizeFunctionName("bad name!")).toBe("bad_name_");
    expect(sanitizeFunctionName("9tool")).toBe("_9tool");
  });

  test("clamps to 64 chars and handles empty names", () => {
    expect(sanitizeFunctionName("x".repeat(100)).length).toBe(64);
    expect(sanitizeFunctionName("")).toBe("_unknown");
  });
});

describe("buildRequestId", () => {
  test("matches the agent/<conversation>/<ts>/<trajectory>/<step> shape", () => {
    const id = buildRequestId("acct_1", "gemini-3.8-flash-medium", 3);
    const parts = id.split("/");
    expect(parts[0]).toBe("agent");
    expect(parts).toHaveLength(5);
    expect(Number(parts[2])).toBeGreaterThan(0);
    // step = contents * 2 - 1
    expect(parts[4]).toBe("5");
  });

  test("is deterministic for the same session key and model", () => {
    const a = buildRequestId("acct_1", "m", 1);
    const b = buildRequestId("acct_1", "m", 1);
    expect(a.split("/")[1]).toBe(b.split("/")[1]);
    expect(a.split("/")[3]).toBe(b.split("/")[3]);
  });
});

describe("buildAntigravityPayload", () => {
  test("wraps the request in the Cloud Code envelope", () => {
    const payload = payloadFor(baseRequest(), "gemini-3.8-flash-medium");

    expect(payload.project).toBe("proj-1");
    expect(payload.model).toBe("gemini-3.8-flash-medium");
    expect(payload.userAgent).toBe("antigravity");
    expect(payload.requestType).toBe("agent");
    expect(typeof payload.requestId).toBe("string");

    const request = payload.request as unknown as Record<string, unknown>;
    expect(Array.isArray(request.contents)).toBe(true);
    expect(request.sessionId).toBeDefined();
  });

  test("maps user/assistant roles and merges consecutive same-role turns", () => {
    const payload = payloadFor(
      baseRequest({
        messages: [
          { role: "system", content: [{ type: "text", text: "be nice" }] },
          { role: "user", content: [{ type: "text", text: "a" }] },
          { role: "assistant", content: [{ type: "text", text: "b" }] },
          { role: "user", content: [{ type: "text", text: "c" }] },
        ],
      }),
    );

    const request = payload.request as unknown as {
      systemInstruction?: { parts: { text: string }[] };
      contents: { role: string; parts: unknown[] }[];
    };

    // System becomes systemInstruction, not a content row
    expect(request.contents[0]?.parts).toEqual([{ text: "a" }]);
    expect(JSON.stringify(request.contents)).not.toContain("be nice");
    expect(request.systemInstruction?.parts[0]?.text).toBe("be nice");
    expect(request.contents).toHaveLength(3);
    expect(request.contents.map((c) => c.role)).toEqual([
      "user",
      "model",
      "user",
    ]);
  });

  test("converts tool calls/results into Gemini function parts", () => {
    const payload = payloadFor(
      baseRequest({
        messages: [
          {
            role: "assistant",
            content: [
              {
                type: "tool_call",
                id: "t1",
                name: "read file",
                arguments: { path: "/x" },
              },
            ],
          },
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "t1", content: "contents" },
            ],
          },
        ],
        tools: [
          {
            name: "read file",
            description: "d",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    );

    const request = payload.request as unknown as {
      contents: { role: string; parts: Record<string, unknown>[] }[];
      tools: { functionDeclarations: { name: string }[] }[];
      toolConfig: { functionCallingConfig: { mode: string } };
    };

    const [opening, firstContent, secondContent] = request.contents;
    expect(opening).toEqual({ role: "user", parts: [{ text: "..." }] });
    const call = firstContent?.parts[0]?.functionCall as {
      id: string;
      name: string;
    };
    expect(call?.id).toBe("t1");
    expect(call?.name).toBe("read_file");
    expect(firstContent?.role).toBe("model");
    // functionResponse must ride in a user role
    expect(secondContent?.role).toBe("user");
    expect(secondContent?.parts[0]?.functionResponse).toBeDefined();

    expect(request.tools[0]?.functionDeclarations[0]?.name).toBe("read_file");
    expect(request.toolConfig.functionCallingConfig.mode).toBe("VALIDATED");
  });

  test("fills a default schema for tools without parameters", () => {
    const payload = payloadFor(baseRequest({ tools: [{ name: "noop" }] }));
    const request = payload.request as unknown as {
      tools: {
        functionDeclarations: { parameters: Record<string, unknown> }[];
      }[];
    };
    expect(request.tools[0]?.functionDeclarations[0]?.parameters.type).toBe(
      "object",
    );
  });

  test("sends no thinking fields and caps maxOutputTokens for unknown models", () => {
    const payload = payloadFor(
      baseRequest({ maxTokens: DEFAULT_MAX_OUTPUT_TOKENS + 1000 }),
    );
    const request = payload.request as unknown as Record<string, unknown>;
    expect(request.thinking).toBeUndefined();
    expect(request.reasoning).toBeUndefined();
    const generationConfig = request.generationConfig as {
      maxOutputTokens: number;
    };
    expect(generationConfig.maxOutputTokens).toBe(DEFAULT_MAX_OUTPUT_TOKENS);
  });

  test("sanitizes tool schemas like 9router's cleanJSONSchemaForAntigravity", () => {
    const payload = payloadFor(
      baseRequest({
        tools: [
          {
            name: "complex_tool",
            description: "d",
            parameters: {
              $schema: "http://json-schema.org/draft-07/schema#",
              type: "object",
              additionalProperties: false,
              propertyNames: { type: "string" },
              properties: {
                name: {
                  type: ["string", "null"],
                  minLength: 1,
                  exclusiveMinimum: 0,
                },
                tags: { type: "array", items: { type: "string" } },
                mode: { const: "auto" },
                where: { anyOf: [{ type: "string" }, { type: "number" }] },
              },
            },
          },
        ],
      }),
    );

    const request = payload.request as unknown as {
      tools: {
        functionDeclarations: { parameters: Record<string, unknown> }[];
      }[];
    };
    const raw = JSON.stringify(
      request.tools[0]?.functionDeclarations[0]?.parameters,
    );

    // Unsupported keywords are stripped recursively
    expect(raw).not.toContain("$schema");
    expect(raw).not.toContain("propertyNames");
    expect(raw).not.toContain("exclusiveMinimum");
    expect(raw).not.toContain("additionalProperties");
    expect(raw).not.toContain("minLength");

    const params = request.tools[0]?.functionDeclarations[0]?.parameters as {
      type: string;
      properties: Record<string, Record<string, unknown>>;
      required?: string[];
    };
    // type arrays flatten to the first concrete type
    expect(params.properties.name?.type).toBe("string");
    // const converts to enum + type string
    expect(params.properties.mode).toEqual({
      type: "string",
      enum: ["auto"],
    });
    // anyOf flattens to the best variant
    expect(params.properties.where).toEqual({ type: "string" });
    // nested items keep their type
    expect(params.properties.tags?.items).toEqual({ type: "string" });
    // empty required arrays are removed
    expect(params.required).toBeUndefined();
  });

  test("fills a reason placeholder into empty object schemas", () => {
    const payload = payloadFor(
      baseRequest({
        tools: [
          {
            name: "hollow",
            description: "d",
            parameters: { type: "object", properties: {} },
          },
        ],
      }),
    );
    const request = payload.request as unknown as {
      tools: {
        functionDeclarations: { parameters: Record<string, unknown> }[];
      }[];
    };
    const params = request.tools[0]?.functionDeclarations[0]?.parameters as {
      properties: { reason?: unknown };
      required?: string[];
    };
    expect(params.properties.reason).toBeDefined();
    expect(params.required).toEqual(["reason"]);
  });

  test("uses the default reason schema for tools without parameters", () => {
    expect(defaultParameterSchema().type).toBe("object");
    expect(cleanJSONSchemaForAntigravity(null).properties).toBeDefined();
  });
});

describe("system prompt", () => {
  const systemRequest = (...messages: CanonicalMessage[]) =>
    payloadFor(baseRequest({ messages })).request;
  const system = (text: string): CanonicalMessage => ({
    role: "system",
    content: [{ type: "text", text }],
  });

  test("is one part, blank lines included", () => {
    const request = systemRequest(system("a\n\nb"), user("hi"));
    expect(request.systemInstruction?.parts).toEqual([{ text: "a\n\nb" }]);
  });

  test("is omitted when blank", () => {
    const request = systemRequest(system(" \n"), user("hi"));
    expect(request.systemInstruction).toBeUndefined();
  });

  test("becomes the user turn when there is nothing else", () => {
    const request = systemRequest(system("only rules"));
    expect(request.contents).toEqual([
      { role: "user", parts: [{ text: "only rules" }] },
    ]);
    expect(request.systemInstruction).toBeUndefined();
  });
});

describe("images", () => {
  test("data URLs become inlineData, remote URLs fileData", () => {
    const { contents } = payloadFor(
      baseRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "image", image: "data:image/webp;base64,QUJD" },
              { type: "text", text: "compare" },
              { type: "image", image: "https://x.test/y.JPG?size=1" },
              { type: "image", image: "https://x.test/raw" },
            ],
          },
        ],
      }),
    ).request;
    expect(contents).toEqual([
      {
        role: "user",
        parts: [
          { inlineData: { mimeType: "image/webp", data: "QUJD" } },
          { text: "compare" },
          {
            fileData: {
              fileUri: "https://x.test/y.JPG?size=1",
              mimeType: "image/jpeg",
            },
          },
          {
            fileData: { fileUri: "https://x.test/raw", mimeType: "image/png" },
          },
        ],
      },
    ]);
  });
});

describe("models", () => {
  test("retired tier ids go out as the shared id plus a thinking level", () => {
    const payload = payloadFor(baseRequest(), "gemini-3.7-flash-high");
    expect(payload.model).toBe("gemini-3.7-flash-tiered");
    expect(payload.request.generationConfig?.thinkingConfig).toEqual({
      thinkingLevel: "high",
      includeThoughts: true,
    });
    expect(payloadFor(baseRequest(), "gemini-3.1-pro-high").model).toBe(
      "gemini-pro-agent",
    );
  });

  test.each([
    ["gemini-3.8-flash-low", "low"],
    ["gemini-4-carbon-medium", "medium"],
    ["gemini-4-neon-xhigh", "xhigh"],
    ["gemini-pro-agent", undefined],
    ["gemini-3.1-pro-high", undefined],
    ["claude-opus-5-5-high", undefined],
    ["gpt-oss-120b-medium", undefined],
  ])("%s thinks at %p", (model, level) => {
    const config = payloadFor(baseRequest(), model).request.generationConfig;
    expect(
      (config?.thinkingConfig as { thinkingLevel?: string } | undefined)
        ?.thinkingLevel,
    ).toBe(level as string);
  });

  test.each([
    ["gemini-4-hydrogen-low", 100, 8_192],
    ["gemini-3.8-flash-high", 100, 64_000],
    ["gemini-4-neon-high", 200_000, 65_536],
    ["claude-opus-5-5-high", 200_000, 128_000],
    ["claude-opus-5-5-high", 100, 100],
    ["unknown-model", 200_000, 64_000],
  ])("%s with max_tokens %d asks for %d", (model, maxTokens, expected) => {
    const { generationConfig } = payloadFor(
      baseRequest({ maxTokens }),
      model,
    ).request;
    expect(generationConfig?.maxOutputTokens).toBe(expected);
  });

  test("temperature is only sent to models that accept it", () => {
    const temperature = (model: string) =>
      payloadFor(baseRequest({ temperature: 0.3 }), model).request
        .generationConfig?.temperature;
    expect(temperature("gemini-3.8-flash-low")).toBe(0.3);
    expect(temperature("claude-sonnet-4-6")).toBe(0.3);
    expect(temperature("gemini-4-neon-low")).toBeUndefined();
    expect(temperature("claude-opus-5-5-low")).toBeUndefined();
  });
});

describe("tool choice", () => {
  const config = (
    model: string,
    toolChoice?: CanonicalRequest["toolChoice"],
  ) => {
    const { request } = payloadFor(
      baseRequest({ tools: [{ name: "read file" }], toolChoice }),
      model,
    );
    expect(request.tools).toHaveLength(1);
    return request.toolConfig?.functionCallingConfig;
  };

  test("is VALIDATED by default, except on Claude 5.5", () => {
    expect(config("gemini-4-carbon-high")).toEqual({ mode: "VALIDATED" });
    expect(config("claude-sonnet-4-6")).toEqual({ mode: "VALIDATED" });
    expect(config("claude-opus-5-5-high")).toBeUndefined();
  });

  test("follows the client, but never forces Claude", () => {
    expect(config("gemini-4-carbon-high", { name: "read file" })).toEqual({
      mode: "ANY",
      allowedFunctionNames: ["read_file"],
    });
    expect(config("claude-opus-5-5-high", "required")).toBeUndefined();
    expect(config("claude-opus-5-5-high", "none")).toEqual({ mode: "NONE" });
    expect(config("claude-opus-4-6-thinking", "required")).toEqual({
      mode: "VALIDATED",
    });
    expect(config("claude-sonnet-4-6", "none")).toEqual({ mode: "NONE" });
  });
});

describe("turns", () => {
  const contentsFor = (model: string, ...messages: CanonicalMessage[]) =>
    payloadFor(baseRequest({ messages }), model).request.contents;

  test("a leading assistant message gets a user turn before it", () => {
    const contents = contentsFor("m", assistant("hello"), user("hi"));
    expect(contents.map((c) => c.role)).toEqual(["user", "model", "user"]);
  });

  test("a trailing assistant message gets a user turn after it", () => {
    expect(contentsFor("m", user("hi"), assistant("Sure:")).at(-1)).toEqual({
      role: "user",
      parts: [{ text: "Continue." }],
    });
  });

  test("a trailing tool call is answered under its own id and name", () => {
    expect(contentsFor("m", user("hi"), call("c1")).at(-1)).toEqual({
      role: "user",
      parts: [
        {
          functionResponse: {
            id: "c1",
            name: "read_file",
            response: { result: "Continue." },
          },
        },
      ],
    });
  });

  test("tool results are ordered the way each family needs", () => {
    const order = (model: string) =>
      contentsFor(
        model,
        user("hi"),
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "a", name: "t", arguments: {} },
            { type: "tool_call", id: "b", name: "t", arguments: {} },
          ],
        },
        result("a"),
        user("note"),
        result("b"),
      )
        .at(-1)
        ?.parts.map((p) => (p.functionResponse ? "result" : "text"));
    expect(order("gemini-4-neon-high")).toEqual(["text", "result", "result"]);
    expect(order("claude-sonnet-4-6")).toEqual(["result", "result", "text"]);
    expect(order("gemini-3.8-flash-low")).toEqual(["result", "text", "result"]);
  });

  test("reused tool call ids are made unique and stay paired", () => {
    const contents = contentsFor(
      "m",
      user("hi"),
      call("call_0", "first"),
      result("call_0", "one"),
      call("call_0", "second"),
      result("call_0", "two"),
    );
    const parts = contents.flatMap((c) => c.parts).slice(1);
    expect(
      parts.map((p) => {
        const f = (p.functionCall ?? p.functionResponse) as {
          id: string;
          name: string;
          response?: { result: string };
        };
        return [f.id, f.name, f.response?.result];
      }),
    ).toEqual([
      ["call_0", "first", undefined],
      ["call_0", "first", "one"],
      ["call_0-2", "second", undefined],
      ["call_0-2", "second", "two"],
    ]);
  });

  test("empty text parts and unparsable arguments are not sent", () => {
    const contents = contentsFor("m", user("hi"), {
      role: "assistant",
      content: [
        { type: "text", text: "" },
        { type: "tool_call", id: "a", name: "t", arguments: "" },
      ],
    });
    expect(contents[1]?.parts).toHaveLength(1);
    expect(contents[1]?.parts[0]?.functionCall).toMatchObject({ args: {} });
  });
});

describe("tool names", () => {
  test("two names that sanitize alike stay two tools", () => {
    const { tools } = payloadFor(
      baseRequest({ tools: [{ name: "read file" }, { name: "read_file" }] }),
    ).request;
    expect(tools?.[0]?.functionDeclarations.map((d) => d.name)).toEqual([
      "read_file",
      "read_file_2",
    ]);
  });
});

describe("thought signatures", () => {
  const signatureFor = (model: string, accountId = "k", id = "c1") =>
    callParts(
      payloadFor(
        baseRequest({ messages: [user("hi"), call(id), result(id)] }),
        model,
        accountId,
      ),
    )[0]?.thoughtSignature;

  test.each([
    ["gemini-3.8-flash-low", IMPORTED_HISTORY_SIGNATURE],
    ["gemini-4-neon-high", IMPORTED_HISTORY_SIGNATURE],
    ["gemini-pro-agent", IMPORTED_HISTORY_SIGNATURE],
    ["claude-sonnet-4-6", undefined],
    ["gpt-oss-120b-medium", undefined],
  ])("imported history on %s carries %p", (model, expected) => {
    expect(signatureFor(model)).toBe(expected as string);
  });

  test("only the first call of a parallel group gets the marker", () => {
    const parts = callParts(
      payloadFor(
        baseRequest({ messages: [user("hi"), call("a"), call("b")] }),
        "gemini-4-neon-high",
      ),
    );
    expect(parts.map((p) => p.thoughtSignature)).toEqual([
      IMPORTED_HISTORY_SIGNATURE,
      undefined,
    ]);
  });

  test("a stored signature is replayed to its own account and model only", () => {
    const claude = "claude-sonnet-4-6";
    storeThoughtSignature("sig1", "from-claude", `acct_a:${claude}`);
    expect(signatureFor(claude, "acct_a", "sig1")).toBe("from-claude");
    expect(signatureFor(claude, "acct_b", "sig1")).toBeUndefined();
    expect(signatureFor("gemini-4-neon-high", "acct_a", "sig1")).toBe(
      IMPORTED_HISTORY_SIGNATURE,
    );
  });

  test("survive a restart through SQLite", () => {
    runMigrations();
    storeThoughtSignature("restart-call", "durable-signature", "acct:m");
    clearThoughtSignatureMemory();
    expect(getThoughtSignature("restart-call", "acct:m")).toBe(
      "durable-signature",
    );
  });

  test("the scope never holds the credential", () => {
    const ctx = createGeminiContext(
      "Antigravity",
      baseRequest(),
      { apiKey: "secret-token" },
      "m",
    );
    expect(JSON.stringify(ctx)).not.toContain("secret-token");
  });
});

describe("session identity", () => {
  const identity = (accountId: string, ...messages: CanonicalMessage[]) => {
    const payload = payloadFor(baseRequest({ messages }), "m", accountId);
    const [, conversation, , trajectory] = String(payload.requestId).split("/");
    return { sessionId: payload.request.sessionId, conversation, trajectory };
  };

  test("stays the same as the conversation grows", () => {
    const first = identity("acct", user("hi"));
    expect(first.sessionId).toMatch(/^-\d+$/);
    expect(identity("acct", user("hi"), assistant("yo"), user("more"))).toEqual(
      first,
    );
  });

  test("differs per opening message and per account", () => {
    const first = identity("acct", user("hi"));
    for (const other of [
      identity("acct", user("bye")),
      identity("acct2", user("hi")),
    ]) {
      expect(other.sessionId).not.toBe(first.sessionId);
      expect(other.conversation).not.toBe(first.conversation);
    }
  });
});

describe("cleanJSONSchemaForAntigravity", () => {
  test("keeps only the fields Gemini knows", () => {
    expect(
      cleanJSONSchemaForAntigravity({
        type: "object",
        minProperties: 1,
        maxProperties: 5,
        markdownDescription: "x",
        properties: {
          a: { type: "string", errorMessage: "x", "~optional": true },
          count: { type: "integer", enum: [1, 2], minimum: 1 },
          mode: { type: "string", enum: ["x", "y"], minimum: 1 },
          list: { type: "array" },
        },
        required: ["a", "gone"],
      }),
    ).toEqual({
      type: "object",
      properties: {
        a: { type: "string" },
        count: { type: "integer", minimum: 1 },
        mode: { type: "string", enum: ["x", "y"] },
        list: { type: "array", items: { type: "string" } },
      },
      required: ["a"],
    });
  });

  test("empty enum values are dropped, and enum with the last of them", () => {
    expect(
      cleanJSONSchemaForAntigravity({
        type: "object",
        properties: {
          order: { type: "string", enum: ["", "asc", null] },
          blank: { type: "string", enum: [""] },
        },
      }).properties,
    ).toEqual({
      order: { type: "string", enum: ["asc"] },
      blank: { type: "string" },
    });
  });

  test("a type that only allOf declares is kept", () => {
    expect(
      cleanJSONSchemaForAntigravity({
        type: "object",
        properties: {
          n: {
            allOf: [{ type: "integer", description: "x" }],
            description: "d",
          },
          list: {
            allOf: [{ allOf: [{ type: "array", items: { type: "integer" } }] }],
          },
        },
      }).properties,
    ).toEqual({
      n: { type: "integer", description: "d" },
      list: { type: "array", items: { type: "integer" } },
    });
  });

  test("parameters named like schema keywords survive", () => {
    const schema = {
      type: "object",
      properties: {
        properties: {
          type: "object",
          properties: { allOf: { type: "string" } },
        },
        type: { type: "string" },
        format: { type: "string" },
        items: { type: "array", items: { type: "number" } },
      },
    };
    expect(cleanJSONSchemaForAntigravity(schema)).toEqual(schema);
  });

  test("does not touch the canonical request", () => {
    const req = baseRequest({
      tools: [
        {
          name: "t",
          parameters: {
            type: "object",
            additionalProperties: false,
            properties: { a: { anyOf: [{ const: 1 }, { type: "null" }] } },
          },
        },
      ],
    });
    const before = structuredClone(req);
    payloadFor(req);
    expect(req).toEqual(before);
  });
});
