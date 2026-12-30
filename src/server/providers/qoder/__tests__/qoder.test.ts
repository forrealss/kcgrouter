import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";

import type { CanonicalRequest } from "../../types";
import { QODER_CHAT_URL_ENCODED, QODER_MODEL_LIST_URL } from "../constants";
import { buildCosyHeaders } from "../cosy";
import { qoderEncodeBody } from "../encoding";
import { qoderModels } from "../models";
import { buildQoderRequestBody, normalizeMessages } from "../payload";

describe("qoderEncodeBody", () => {
  test("preserves base64 length (input length divisible by 3)", () => {
    const input = Buffer.from("abcdef", "utf8"); // 6 bytes → 8 base64 chars
    const encoded = qoderEncodeBody(input);
    expect(encoded.length).toBe(8);
  });

  test("preserves base64 length (input length not divisible by 3)", () => {
    const input = Buffer.from("hello", "utf8"); // 5 bytes → 8 base64 chars (with padding)
    const encoded = qoderEncodeBody(input);
    expect(encoded.length).toBe(8);
  });

  test("handles empty input without throwing", () => {
    const encoded = qoderEncodeBody(Buffer.alloc(0));
    expect(encoded).toBe("");
  });

  test("accepts string and Buffer inputs equivalently", () => {
    const a = qoderEncodeBody("hello");
    const b = qoderEncodeBody(Buffer.from("hello", "utf8"));
    expect(a).toBe(b);
  });

  test("only emits characters from the custom alphabet", () => {
    const allowed = new Set(
      "_doRTgHZBKcGVjlvpC,@aFSx#DPuNJme&i*MzLOEn)sUrthbf%Y^w.(kIQyXqWA!$",
    );
    const encoded = qoderEncodeBody(
      "hello world this is a longer string for testing 0123456789",
    );
    for (const ch of encoded) {
      expect(
        allowed.has(ch),
        `unexpected char in output: ${JSON.stringify(ch)}`,
      ).toBe(true);
    }
  });

  test("is deterministic for identical input", () => {
    expect(qoderEncodeBody("abc")).toBe(qoderEncodeBody("abc"));
  });

  test("produces different output for different input", () => {
    expect(qoderEncodeBody("abc")).not.toBe(qoderEncodeBody("xyz"));
  });
});

describe("buildCosyHeaders", () => {
  const creds = {
    userId: "test-user-id",
    authToken: "dt-test-token",
    name: "Test",
    email: "test@example.com",
    machineId: "fixed-machine-id",
  };

  test("produces all required Cosy-* headers", () => {
    const headers = buildCosyHeaders(
      Buffer.alloc(0),
      QODER_MODEL_LIST_URL,
      creds,
    );
    const required = [
      "Authorization",
      "Cosy-Key",
      "Cosy-User",
      "Cosy-Date",
      "Cosy-Version",
      "Cosy-Machineid",
      "Cosy-Machinetoken",
      "Cosy-Machinetype",
      "Cosy-Machineos",
      "Cosy-Clienttype",
      "Cosy-Clientip",
      "Cosy-Bodyhash",
      "Cosy-Bodylength",
      "Cosy-Sigpath",
      "Cosy-Data-Policy",
      "Login-Version",
      "X-Request-Id",
    ];
    for (const key of required) {
      expect(headers[key], `missing header ${key}`).toBeDefined();
    }
  });

  test("Authorization is a Bearer COSY token with payload+sig", () => {
    const headers = buildCosyHeaders(
      Buffer.alloc(0),
      QODER_MODEL_LIST_URL,
      creds,
    );
    expect(headers.Authorization).toMatch(
      /^Bearer COSY\.[A-Za-z0-9+/=]+\.[a-f0-9]{32}$/,
    );
  });

  test("Cosy-Sigpath strips the leading /algo prefix", () => {
    const headers = buildCosyHeaders(
      Buffer.alloc(0),
      QODER_MODEL_LIST_URL,
      creds,
    );
    expect(headers["Cosy-Sigpath"]).toBe("/api/v2/model/list");
  });

  test("Cosy-Sigpath also handles the encoded chat URL", () => {
    const headers = buildCosyHeaders(
      Buffer.from("body", "utf8"),
      QODER_CHAT_URL_ENCODED,
      creds,
    );
    expect(headers["Cosy-Sigpath"]).toBe(
      "/api/v2/service/pro/sse/agent_chat_generation",
    );
  });

  test("Cosy-Bodyhash is the MD5 of the request body, Cosy-Bodylength is the length", () => {
    const body = Buffer.from("hello qoder", "utf8");
    const headers = buildCosyHeaders(body, QODER_MODEL_LIST_URL, creds);
    const expectedHash = createHash("md5").update(body).digest("hex");
    expect(headers["Cosy-Bodyhash"]).toBe(expectedHash);
    expect(headers["Cosy-Bodylength"]).toBe(String(body.length));
  });

  test("empty body produces the canonical empty-MD5 hash", () => {
    const headers = buildCosyHeaders(
      Buffer.alloc(0),
      QODER_MODEL_LIST_URL,
      creds,
    );
    expect(headers["Cosy-Bodyhash"]).toBe("d41d8cd98f00b204e9800998ecf8427e");
    expect(headers["Cosy-Bodylength"]).toBe("0");
  });

  test("Cosy-Machineid + Cosy-Machinetoken match the supplied machineId", () => {
    const headers = buildCosyHeaders(
      Buffer.alloc(0),
      QODER_MODEL_LIST_URL,
      creds,
    );
    expect(headers["Cosy-Machineid"]).toBe("fixed-machine-id");
    expect(headers["Cosy-Machinetoken"]).toBe("fixed-machine-id");
  });

  test("auto-generates a machineId when none is supplied", () => {
    const headers = buildCosyHeaders(Buffer.alloc(0), QODER_MODEL_LIST_URL, {
      ...creds,
      machineId: "",
    });
    expect(headers["Cosy-Machineid"]).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
  });

  test("signatureBody changes the signature, not the body headers", () => {
    const body = Buffer.from("multipart", "utf8");
    const headers = buildCosyHeaders(body, QODER_MODEL_LIST_URL, creds, "9");
    const [, payload, signature] = (headers.Authorization ?? "").split(".");
    const signed = [
      payload,
      headers["Cosy-Key"],
      headers["Cosy-Date"],
      "9",
      headers["Cosy-Sigpath"],
    ].join("\n");
    expect(signature).toBe(createHash("md5").update(signed).digest("hex"));
    expect(headers["Cosy-Bodyhash"]).toBe(
      createHash("md5").update(body).digest("hex"),
    );
    expect(headers["Cosy-Bodylength"]).toBe("9");
  });

  test("throws when userId is missing", () => {
    expect(() =>
      buildCosyHeaders(Buffer.alloc(0), QODER_MODEL_LIST_URL, {
        ...creds,
        userId: "",
      }),
    ).toThrow(/user id is empty/);
  });

  test("throws when authToken is missing", () => {
    expect(() =>
      buildCosyHeaders(Buffer.alloc(0), QODER_MODEL_LIST_URL, {
        ...creds,
        authToken: "",
      }),
    ).toThrow(/auth token is empty/);
  });

  test("Cosy-User reflects the supplied userId verbatim", () => {
    const headers = buildCosyHeaders(
      Buffer.alloc(0),
      QODER_MODEL_LIST_URL,
      creds,
    );
    expect(headers["Cosy-User"]).toBe("test-user-id");
  });

  test("two calls with identical inputs differ only in fresh-randomness fields", () => {
    const a = buildCosyHeaders(
      Buffer.from("payload", "utf8"),
      QODER_CHAT_URL_ENCODED,
      creds,
    );
    const b = buildCosyHeaders(
      Buffer.from("payload", "utf8"),
      QODER_CHAT_URL_ENCODED,
      creds,
    );
    expect(a["Cosy-User"]).toBe(b["Cosy-User"]);
    expect(a["Cosy-Bodyhash"]).toBe(b["Cosy-Bodyhash"]);
    expect(a["Cosy-Bodylength"]).toBe(b["Cosy-Bodylength"]);
    expect(a["Cosy-Sigpath"]).toBe(b["Cosy-Sigpath"]);
    expect(a["Cosy-Machineid"]).toBe(b["Cosy-Machineid"]);
    expect(a["X-Request-Id"]).not.toBe(b["X-Request-Id"]);
  });
});

describe("normalizeMessages", () => {
  test("hoists role:system out of messages into systemText", () => {
    const result = normalizeMessages([
      { role: "system", content: "you are helpful" },
      { role: "user", content: "hi" },
    ]);
    expect(result.systemText).toBe("you are helpful");
    expect(result.messages).toHaveLength(1);
    expect((result.messages[0] as { role: string }).role).toBe("user");
  });

  test("flattens multipart text content into a string", () => {
    const result = normalizeMessages([
      {
        role: "user",
        content: [
          { type: "text", text: "part1" },
          { type: "text", text: "part2" },
        ],
      },
    ]);
    expect((result.messages[0] as { content: string }).content).toBe(
      "part1\npart2",
    );
  });

  test("keeps text and images as an array", () => {
    const content = [
      { type: "text", text: "what is this" },
      { type: "image_url", image_url: { url: "https://x.test/a.png" } },
    ];
    const result = normalizeMessages([{ role: "user", content }]);
    expect(result.messages).toEqual([{ role: "user", content }]);
  });

  test("joins multiple system messages with a blank line", () => {
    const result = normalizeMessages([
      { role: "system", content: "rule 1" },
      { role: "system", content: "rule 2" },
      { role: "user", content: "hi" },
    ]);
    expect(result.systemText).toBe("rule 1\n\nrule 2");
  });

  test("returns empty results for empty input", () => {
    const result = normalizeMessages([]);
    expect(result.messages).toEqual([]);
    expect(result.systemText).toBe("");
  });
});

describe("buildQoderRequestBody", () => {
  const modelConfig = {
    key: "ultimate",
    is_reasoning: false,
    max_output_tokens: 8192,
  };

  function makeRequest(
    overrides: Partial<CanonicalRequest> = {},
  ): CanonicalRequest {
    return {
      messages: [
        { role: "system", content: [{ type: "text", text: "be terse" }] },
        { role: "user", content: [{ type: "text", text: "hello qoder" }] },
      ],
      stream: true,
      ...overrides,
    };
  }

  test("strips the qoder/ model prefix", () => {
    const plan = buildQoderRequestBody(
      makeRequest(),
      "qoder/ultimate",
      modelConfig,
      "u1",
    );
    expect(plan.qoderKey).toBe("ultimate");
  });

  test("hoists system text and keeps the user message", () => {
    const plan = buildQoderRequestBody(
      makeRequest(),
      "ultimate",
      modelConfig,
      "u1",
    );
    const payload = plan.payload;
    expect(payload.system).toBe("be terse");
    expect(Array.isArray(payload.messages)).toBe(true);
    const roles = (payload.messages as Array<{ role: string }>).map(
      (m) => m.role,
    );
    expect(roles).toEqual(["user"]);
  });

  test("mirrors the model config in model_config + chat_context.extra", () => {
    const plan = buildQoderRequestBody(
      makeRequest(),
      "ultimate",
      modelConfig,
      "u1",
    );
    const payload = plan.payload;
    const mc = payload.model_config as { key: string; is_reasoning: boolean };
    expect(mc.key).toBe("ultimate");
    expect(mc.is_reasoning).toBe(false);
    const extra = (
      payload.chat_context as {
        extra: { modelConfig: { key: string } };
      }
    ).extra;
    expect(extra.modelConfig.key).toBe("ultimate");
  });

  test("caps max_tokens at the request maxTokens when smaller than the model cap", () => {
    const plan = buildQoderRequestBody(
      makeRequest({ maxTokens: 128 }),
      "ultimate",
      modelConfig,
      "u1",
    );
    const parameters = plan.payload.parameters as { max_tokens: number };
    expect(parameters.max_tokens).toBe(128);
  });

  test("keeps the model cap when the request has no maxTokens", () => {
    const plan = buildQoderRequestBody(
      makeRequest(),
      "ultimate",
      modelConfig,
      "u1",
    );
    const parameters = plan.payload.parameters as { max_tokens: number };
    expect(parameters.max_tokens).toBe(8192);
  });

  test("includes tools when provided", () => {
    const plan = buildQoderRequestBody(
      makeRequest({
        tools: [{ name: "get_weather", description: "Weather lookup" }],
      }),
      "ultimate",
      modelConfig,
      "u1",
    );
    expect(Array.isArray(plan.payload.tools)).toBe(true);
    expect((plan.payload.tools as unknown[]).length).toBe(1);
  });

  test("keeps parallel tool results", () => {
    const { payload } = buildQoderRequestBody(
      makeRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "tool_result", toolCallId: "a", content: "1" },
              { type: "tool_result", toolCallId: "b", content: "2" },
              { type: "text", text: "go" },
            ],
          },
        ],
      }),
      "ultimate",
      modelConfig,
      "u1",
    );
    expect(payload.messages).toEqual([
      { role: "tool", tool_call_id: "a", content: "1" },
      { role: "tool", tool_call_id: "b", content: "2" },
      { role: "user", content: "go" },
    ]);
  });

  test("a different image gives a different record id", () => {
    const build = (image: string) =>
      buildQoderRequestBody(
        makeRequest({
          messages: [
            {
              role: "user",
              content: [
                { type: "text", text: "look" },
                { type: "image", image },
              ],
            },
          ],
        }),
        "ultimate",
        modelConfig,
        "u1",
      ).payload;
    const a = build("https://x.test/a.png");
    expect(a.chat_record_id).not.toBe(
      build("https://x.test/b.png").chat_record_id,
    );
    expect((a.chat_context as { text: string }).text).toBe("look");
  });

  describe("context size", () => {
    const sizes = [
      { token_count: 200_000, is_default: true },
      { token_count: 1_000_000 },
      { token_count: 400_000 },
    ];
    const tiered = {
      ...modelConfig,
      max_input_tokens: 180_000,
      context_config: sizes,
    };
    const build = (text: string, config = tiered as typeof modelConfig) =>
      buildQoderRequestBody(
        makeRequest({
          messages: [{ role: "user", content: [{ type: "text", text }] }],
        }),
        "ultimate",
        config,
        "u1",
      ).payload as {
        parameters: { context_length?: number };
        model_config: { max_input_tokens?: number };
        chat_context: {
          extra: { ideModelConfigOverride?: { max_input_tokens: number } };
        };
      };

    test("a prompt that fits leaves the payload alone", () => {
      const payload = build("hi");
      expect(payload.parameters).not.toHaveProperty("context_length");
      expect(payload.model_config).toEqual(tiered);
      expect(payload.chat_context.extra).not.toHaveProperty(
        "ideModelConfigOverride",
      );
    });

    test.each([
      ["the smallest that fits", "x".repeat(1_000_000), 400_000],
      ["CJK at one token each", "\u6f22".repeat(200_000), 400_000],
      ["the largest when none fits", "x".repeat(8_000_000), 1_000_000],
    ])("picks %s", (_name, text, expected) => {
      for (const context_config of [sizes, Object.assign({}, sizes)]) {
        const config = { ...tiered, context_config };
        const payload = build(text, config);
        expect(payload.parameters.context_length).toBe(expected);
        expect(payload.model_config.max_input_tokens).toBe(expected);
        expect(
          payload.chat_context.extra.ideModelConfigOverride?.max_input_tokens,
        ).toBe(expected);
        // The config object is the cached one.
        expect(config.max_input_tokens).toBe(180_000);
      }
    });

    test("a model without sizes is left alone", () => {
      const payload = build("x".repeat(1_000_000), modelConfig);
      expect(payload.parameters.context_length).toBeUndefined();
      expect(payload.model_config).toEqual({ ...modelConfig } as object);
    });
  });
});

describe("qoderModels", () => {
  test("has the current keys only", () => {
    const ids = qoderModels.map((m) => m.id);
    expect(ids).toHaveLength(18);
    expect(ids).toEqual(
      expect.arrayContaining([
        "lite",
        "gmodel",
        "gfmodel",
        "qmodel_38max",
        "qfmodel",
        "smodel",
        "cmodel",
      ]),
    );
    expect(ids).not.toContain("gm51model");
    expect(ids).not.toContain("qmodel_preview");
  });
});
