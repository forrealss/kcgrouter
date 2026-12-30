import { beforeAll, describe, expect, test } from "bun:test";
import { get, run } from "../../../db/client";
import { runMigrations } from "../../../db/migrations";
import type { CanonicalResponse } from "../../providers/types";
import { fromCanonical, toCanonical } from "../format-translator.service";
import { injectSystemPrompt } from "../system-inject";
import { compress } from "../token-saver.service";

describe("FormatTranslator — OpenAI", () => {
  beforeAll(() => {
    runMigrations();
    const existing = get("SELECT * FROM app_settings WHERE id = 1");
    if (!existing) {
      run(
        "INSERT INTO app_settings (id, password_hash, theme, token_saver_default_enabled, caveman_enabled, caveman_level, ponytail_enabled, ponytail_level, created_at, updated_at) VALUES (1, ?, ?, ?, 0, 'full', 0, 'full', ?, ?)",
        "",
        "light",
        1,
        new Date().toISOString(),
        new Date().toISOString(),
      );
    }
  });

  // Property 1
  test("Property 1: OpenAI body produces valid CanonicalRequest", () => {
    const body = {
      model: "gpt-4o",
      messages: [
        { role: "user", content: "Hello" },
        { role: "assistant", content: "Hi there" },
      ],
      stream: false,
      max_tokens: 1000,
      temperature: 0.7,
    };

    const canonical = toCanonical(body, "openai");
    expect(canonical.messages.length).toBe(2);
    const msg0 = canonical.messages[0];
    expect(msg0?.role).toBe("user");
    const part0 = msg0?.content[0];
    expect(part0?.type).toBe("text");
    expect((part0 as { type: "text"; text: string }).text).toBe("Hello");
    expect(canonical.modelHint).toBe("gpt-4o");
    expect(canonical.stream).toBe(false);
  });

  // Property 1 — tool calls
  test("Property 1: OpenAI with tool_calls", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "search", arguments: '{"q":"test"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "results" },
      ],
      stream: false,
    };

    const canonical = toCanonical(body, "openai");
    expect(canonical.messages[0]?.content[0]?.type).toBe("tool_call");
    expect(canonical.messages[1]?.content[0]?.type).toBe("tool_result");
  });

  // Property 3
  test("Property 3: round-trip OpenAI response", () => {
    const response: CanonicalResponse = {
      message: {
        role: "assistant",
        content: [{ type: "text", text: "Hello!" }],
      },
      usage: { inputTokens: 10, outputTokens: 5 },
      finishReason: "stop",
    };

    const openaiResp = fromCanonical(response, "openai") as Record<
      string,
      unknown
    >;
    expect(openaiResp.choices).toBeDefined();
    const choices = openaiResp.choices as {
      message: { content: string };
      finish_reason: string;
    }[];
    expect(choices[0]?.message.content).toBe("Hello!");
    expect(choices[0]?.finish_reason).toBe("stop");
  });

  // Property 4 — invalid payload
  test("Property 4: invalid OpenAI body throws", () => {
    expect(() => toCanonical({ not_messages: true }, "openai")).toThrow(
      /missing messages/,
    );
    expect(() => toCanonical(null, "openai")).toThrow();
  });
});

describe("FormatTranslator — Anthropic", () => {
  // Property 2
  test("Property 2: Anthropic body produces valid CanonicalRequest", () => {
    const body = {
      model: "claude-3-opus",
      system: "You are helpful",
      messages: [{ role: "user", content: "Hello" }],
      max_tokens: 2000,
      stream: false,
    };

    const canonical = toCanonical(body, "anthropic");
    expect(canonical.messages[0]?.role).toBe("system");
    expect(canonical.messages[1]?.role).toBe("user");
    expect(canonical.modelHint).toBe("claude-3-opus");
  });

  test("Property 2: Anthropic with tool use", () => {
    const body = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "tool_use", id: "tu_1", name: "calc", input: { x: 1 } },
          ],
        },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_1", content: "42" },
          ],
        },
      ],
      stream: false,
    };

    const canonical = toCanonical(body, "anthropic");
    expect(canonical.messages[0]?.content[0]?.type).toBe("tool_call");
    expect(canonical.messages[1]?.content[0]?.type).toBe("tool_result");
  });

  test("Property 3: round-trip Anthropic response", () => {
    const response: CanonicalResponse = {
      message: { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
      usage: { inputTokens: 20, outputTokens: 10 },
      finishReason: "stop",
    };

    const anthropicResp = fromCanonical(response, "anthropic") as Record<
      string,
      unknown
    >;
    expect(anthropicResp.type).toBe("message");
    expect(anthropicResp.stop_reason).toBe("end_turn");
  });

  test("Property 4: invalid Anthropic body throws", () => {
    expect(() => toCanonical({ messages: "not_array" }, "anthropic")).toThrow(
      /missing messages/,
    );
  });
});

describe("FormatTranslator — Anthropic images", () => {
  test("base64 image blocks become data-URL canonical image parts", () => {
    const canonical = toCanonical(
      {
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "look" },
              {
                type: "image",
                source: {
                  type: "base64",
                  media_type: "image/png",
                  data: "AAAA",
                },
              },
              {
                type: "image",
                source: { type: "url", url: "https://example.com/x.png" },
              },
            ],
          },
        ],
      },
      "anthropic",
    );
    expect(canonical.messages[0]?.content).toEqual([
      { type: "text", text: "look" },
      { type: "image", image: "data:image/png;base64,AAAA" },
      { type: "image", image: "https://example.com/x.png" },
    ]);
  });
});

describe("FormatTranslator — block arrays", () => {
  test("an Anthropic system array keeps one text part per block", () => {
    const canonical = toCanonical(
      {
        system: [
          {
            type: "text",
            text: "You are Claude Code",
            cache_control: { type: "ephemeral" },
          },
          { type: "text", text: "" },
          { type: "text", text: "Be brief" },
        ],
        messages: [{ role: "user", content: "hi" }],
      },
      "anthropic",
    );
    expect(canonical.messages[0]).toEqual({
      role: "system",
      content: [
        { type: "text", text: "You are Claude Code" },
        { type: "text", text: "Be brief" },
      ],
    });
    injectSystemPrompt(canonical.messages, "EXTRA");
    expect(canonical.messages[0]?.content[1]).toEqual({
      type: "text",
      text: "Be brief\n\nEXTRA",
    });
  });

  test("an empty system array adds no system message", () => {
    const canonical = toCanonical(
      { system: [], messages: [{ role: "user", content: "hi" }] },
      "anthropic",
    );
    expect(canonical.messages.map((m) => m.role)).toEqual(["user"]);
  });

  test("Anthropic tool_result arrays become text plus image parts", () => {
    const canonical = toCanonical(
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "tool_result",
                tool_use_id: "a",
                is_error: true,
                content: [
                  { type: "text", text: "A" },
                  { type: "text", text: "B" },
                  {
                    type: "image",
                    source: {
                      type: "base64",
                      media_type: "image/png",
                      data: "AAAA",
                    },
                  },
                ],
              },
              { type: "tool_result", tool_use_id: "b", content: null },
              { type: "text", text: "and then" },
            ],
          },
        ],
      },
      "anthropic",
    );
    expect(canonical.messages[0]?.content).toEqual([
      {
        type: "tool_result",
        toolCallId: "a",
        content: "A\nB\n[image attached]",
        isError: true,
      },
      { type: "image", image: "data:image/png;base64,AAAA" },
      { type: "tool_result", toolCallId: "b", content: "" },
      { type: "text", text: "and then" },
    ]);
    // The token saver runs outside any try block, so it must not throw.
    expect(() => compress(canonical.messages, true)).not.toThrow();
  });

  test("OpenAI tool messages accept content-part arrays", () => {
    const canonical = toCanonical(
      {
        messages: [
          {
            role: "tool",
            tool_call_id: "a",
            content: [
              { type: "text", text: "out" },
              { type: "image_url", image_url: { url: "https://x.test/i.png" } },
            ],
          },
        ],
      },
      "openai",
    );
    expect(canonical.messages[0]?.content).toEqual([
      {
        type: "tool_result",
        toolCallId: "a",
        content: "out\n[image attached]",
      },
      { type: "image", image: "https://x.test/i.png" },
    ]);
  });

  test("OpenAI developer messages are system messages", () => {
    const canonical = toCanonical(
      { messages: [{ role: "developer", content: "rules" }] },
      "openai",
    );
    expect(canonical.messages[0]?.role).toBe("system");
  });
});

describe("FormatTranslator — generation controls", () => {
  const openai = (extra: object) =>
    toCanonical({ messages: [], ...extra }, "openai");
  const anthropic = (extra: object) =>
    toCanonical({ messages: [], ...extra }, "anthropic");

  test("token limits: newest OpenAI field wins, nothing is invented", () => {
    expect(openai({ max_completion_tokens: 77, max_tokens: 5 }).maxTokens).toBe(
      77,
    );
    expect(openai({ max_tokens: 5 }).maxTokens).toBe(5);
    expect(openai({ max_tokens: null }).maxTokens).toBeUndefined();
    expect(anthropic({}).maxTokens).toBeUndefined();
  });

  test("tool choice", () => {
    expect(openai({ tool_choice: "required" }).toolChoice).toBe("required");
    expect(
      openai({
        tool_choice: { type: "function", function: { name: "f" } },
      }).toolChoice,
    ).toEqual({ name: "f" });
    expect(anthropic({ tool_choice: { type: "any" } }).toolChoice).toBe(
      "required",
    );
    expect(
      anthropic({ tool_choice: { type: "tool", name: "f" } }).toolChoice,
    ).toEqual({ name: "f" });
    expect(openai({}).toolChoice).toBeUndefined();
    expect(anthropic({}).toolChoice).toBeUndefined();
  });

  test("stop sequences", () => {
    expect(openai({ stop: "X" }).stop).toEqual(["X"]);
    expect(openai({ stop: ["X", "Y"] }).stop).toEqual(["X", "Y"]);
    expect(openai({ stop: null }).stop).toBeUndefined();
    expect(anthropic({ stop_sequences: ["Z"] }).stop).toEqual(["Z"]);
    expect(anthropic({ stop_sequences: [] }).stop).toBeUndefined();
  });

  test("reasoning effort", () => {
    expect(openai({ reasoning_effort: "high" }).reasoningEffort).toBe("high");
    expect(openai({ reasoning: { effort: "low" } }).reasoningEffort).toBe(
      "low",
    );
    expect(openai({}).reasoningEffort).toBeUndefined();
    expect(
      anthropic({ output_config: { effort: "max" } }).reasoningEffort,
    ).toBe("max");
    const budget = (budget_tokens: number) =>
      anthropic({ thinking: { type: "enabled", budget_tokens } })
        .reasoningEffort;
    expect([budget(4_000), budget(16_000), budget(32_000)]).toEqual([
      "low",
      "medium",
      "high",
    ]);
    expect(
      anthropic({ thinking: { type: "adaptive" } }).reasoningEffort,
    ).toBeUndefined();
  });

  test("request-level cache_control", () => {
    const cache_control = { type: "ephemeral", ttl: "1h" };
    expect(anthropic({ cache_control }).cacheControl).toEqual({
      type: "ephemeral",
      ttl: "1h",
    });
    expect(anthropic({}).cacheControl).toBeUndefined();
  });
});

describe("FormatTranslator — reasoning and refusals", () => {
  test("assistant reasoning survives from both formats", () => {
    const expected = [
      { type: "reasoning", text: "why" },
      { type: "text", text: "answer" },
    ];
    expect(
      toCanonical(
        {
          messages: [
            { role: "assistant", content: "answer", reasoning_content: "why" },
          ],
        },
        "openai",
      ).messages[0]?.content as unknown,
    ).toEqual(expected);
    expect(
      toCanonical(
        {
          messages: [
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "why", signature: "s" },
                { type: "text", text: "answer" },
              ],
            },
          ],
        },
        "anthropic",
      ).messages[0]?.content as unknown,
    ).toEqual(expected);
  });

  const response: CanonicalResponse = {
    message: {
      role: "assistant",
      content: [
        { type: "reasoning", text: "why" },
        { type: "text", text: "no" },
        { type: "tool_call", id: "t", name: "f", arguments: "" },
      ],
    },
    usage: {
      inputTokens: 100,
      outputTokens: 5,
      cacheReadTokens: 70,
      cacheWriteTokens: 20,
    },
    finishReason: "content_filter",
  };

  test("OpenAI response", () => {
    expect(fromCanonical(response, "openai")).toMatchObject({
      choices: [
        {
          message: {
            content: "no",
            reasoning_content: "why",
            tool_calls: [{ function: { arguments: "{}" } }],
          },
          finish_reason: "content_filter",
        },
      ],
      usage: {
        prompt_tokens: 100,
        completion_tokens: 5,
        total_tokens: 105,
        prompt_tokens_details: { cached_tokens: 70 },
      },
    });
  });

  test("Anthropic response", () => {
    expect(fromCanonical(response, "anthropic")).toMatchObject({
      content: [
        { type: "thinking", thinking: "why" },
        { type: "text", text: "no" },
        { type: "tool_use", input: {} },
      ],
      stop_reason: "refusal",
      usage: {
        input_tokens: 10,
        output_tokens: 5,
        cache_read_input_tokens: 70,
        cache_creation_input_tokens: 20,
      },
    });
  });
});
