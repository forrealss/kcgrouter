import { afterEach, describe, expect, test } from "bun:test";
import type { CanonicalRequest } from "../../types";
import { kiroAdapter } from "../adapter";
import { convertTools, normalizeModelId } from "../schema";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

/**
 * Captures the JSON body the adapter sends upstream so payload shape can be
 * asserted directly. Returns a 400 so `send()` fails fast after capture.
 */
function capturePayload(): () => Record<string, unknown> {
  let captured: Record<string, unknown> = {};
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    captured = JSON.parse(init.body as string);
    return new Response("{}", { status: 400 });
  }) as unknown as typeof fetch;
  return () => captured;
}

async function buildPayload(
  req: CanonicalRequest,
): Promise<Record<string, unknown>> {
  const get = capturePayload();
  await kiroAdapter
    .send(req, { apiKey: "k" }, "claude-sonnet-5")
    .catch(() => {});
  return get();
}

type KiroUserMessage = {
  userInputMessage?: {
    content?: string;
    userInputMessageContext?: {
      toolResults?: Array<{
        toolUseId: string;
        status: string;
        content: unknown;
      }>;
      tools?: Array<{
        toolSpecification?: {
          name?: string;
          inputSchema?: { json?: Record<string, unknown> };
        };
      }>;
    };
  };
  assistantResponseMessage?: {
    toolUses?: Array<Record<string, unknown>>;
  };
};

function conversationState(payload: Record<string, unknown>) {
  return payload.conversationState as {
    currentMessage: KiroUserMessage;
    history: KiroUserMessage[];
  };
}

test("tool result content is a [{ text }] block array, not a bare string", async () => {
  // Kiro rejects a toolResult whose content is a plain string with
  // 400 "Improperly formed request".
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "list files" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "t1",
            name: "bash",
            arguments: { command: "ls" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "t1", content: "total 196" },
        ],
      },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ],
  });

  const state = conversationState(payload);
  const withResults = [...state.history, state.currentMessage].find(
    (m) => m.userInputMessage?.userInputMessageContext?.toolResults,
  );
  const results =
    withResults?.userInputMessage?.userInputMessageContext?.toolResults;

  expect(results).toBeDefined();
  expect(results?.[0]?.content).toEqual([{ text: "total 196" }]);
});

test("empty tool result content falls back to a placeholder", async () => {
  // content: [{ text: "" }] is also rejected by Kiro.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "run" }] },
      {
        role: "assistant",
        content: [{ type: "tool_call", id: "t1", name: "bash", arguments: {} }],
      },
      {
        role: "tool",
        content: [{ type: "tool_result", toolCallId: "t1", content: "" }],
      },
    ],
  });

  const state = conversationState(payload);
  const results =
    state.currentMessage.userInputMessage?.userInputMessageContext?.toolResults;

  expect(results?.[0]?.content).toEqual([{ text: "(no output)" }]);
});

test("tool schemas drop keys Kiro rejects", async () => {
  const payload = await buildPayload({
    stream: false,
    messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
    tools: [
      {
        name: "bash",
        description: "Run a command",
        parameters: {
          $schema: "http://json-schema.org/draft-07/schema#",
          type: "object",
          additionalProperties: false,
          required: [],
          properties: {
            command: { type: "string" },
            opts: {
              type: "object",
              additionalProperties: false,
              anyOf: [{ type: "string" }],
              properties: { cwd: { type: "string" } },
            },
          },
        },
      },
    ],
  });

  const state = conversationState(payload);
  const tools =
    state.currentMessage.userInputMessage?.userInputMessageContext?.tools ??
    state.history[0]?.userInputMessage?.userInputMessageContext?.tools;

  const schema = tools?.[0]?.toolSpecification?.inputSchema?.json;
  expect(schema).toBeDefined();

  const flat = JSON.stringify(schema);
  expect(flat).not.toContain("additionalProperties");
  expect(flat).not.toContain("$schema");
  expect(flat).not.toContain("anyOf");

  // Nested properties must survive sanitization.
  const props = (schema as { properties?: Record<string, unknown> }).properties;
  expect(props?.command).toEqual({ type: "string" });
});

test("tool results in user-role messages are preserved (Anthropic shape)", async () => {
  // The Anthropic translator puts tool_result blocks in *user* messages, paired
  // with a preceding assistant tool_use.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "t9",
            name: "bash",
            arguments: { command: "ls" },
          },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", toolCallId: "t9", content: "ok" }],
      },
    ],
  });

  const state = conversationState(payload);
  const all = [...state.history, state.currentMessage];
  const results = all
    .map((m) => m.userInputMessage?.userInputMessageContext?.toolResults)
    .find((r) => r && r.length > 0);

  expect(results?.[0]?.toolUseId).toBe("t9");
  expect(results?.[0]?.content).toEqual([{ text: "ok" }]);
});

test("tools live on currentMessage, not on history turns", async () => {
  // Kiro validates toolUses/toolResults in history against the tools schema on
  // currentMessage. Leaving the schema on a history turn is rejected.
  const payload = await buildPayload({
    stream: false,
    tools: [
      { name: "bash", description: "run", parameters: { type: "object" } },
    ],
    messages: [
      { role: "user", content: [{ type: "text", text: "list files" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "t1",
            name: "bash",
            arguments: { command: "ls" },
          },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool_result", toolCallId: "t1", content: "out" }],
      },
      { role: "user", content: [{ type: "text", text: "now what" }] },
    ],
  });

  const state = conversationState(payload);

  // currentMessage must carry the schema.
  expect(
    state.currentMessage.userInputMessage?.userInputMessageContext?.tools,
  ).toBeDefined();

  // No history turn may carry it.
  for (const item of state.history) {
    expect(
      item.userInputMessage?.userInputMessageContext?.tools,
    ).toBeUndefined();
  }
});

test("history starts with a user turn", async () => {
  // Kiro returns "Improperly formed request" for assistant-first history.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "assistant", content: [{ type: "text", text: "I begin" }] },
      { role: "user", content: [{ type: "text", text: "hello" }] },
    ],
  });

  const state = conversationState(payload);
  if (state.history.length > 0) {
    expect(state.history[0]?.userInputMessage).toBeDefined();
  }
});

test("history alternates user/assistant turns", async () => {
  // Two consecutive user turns require a synthetic assistant turn between them.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "one" }] },
      { role: "user", content: [{ type: "text", text: "two" }] },
      { role: "user", content: [{ type: "text", text: "three" }] },
    ],
  });

  const state = conversationState(payload);
  for (let i = 1; i < state.history.length; i++) {
    const prev = state.history[i - 1];
    const cur = state.history[i];
    const bothUser = prev?.userInputMessage && cur?.userInputMessage;
    expect(bothUser).toBeFalsy();
  }
});

test("orphaned tool results degrade to text", async () => {
  // A tool result with no preceding assistant toolUses is rejected, so it must
  // be inlined as text instead.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "hi" }] },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "ghost", content: "orphan" },
        ],
      },
    ],
  });

  const state = conversationState(payload);
  const all = [...state.history, state.currentMessage];

  // No toolResults may survive without a preceding assistant toolUses.
  for (let i = 0; i < all.length; i++) {
    const results =
      all[i]?.userInputMessage?.userInputMessageContext?.toolResults;
    if (!results) continue;
    const prev = all[i - 1];
    expect(prev?.assistantResponseMessage?.toolUses?.length).toBeGreaterThan(0);
  }

  // The text must be preserved somewhere.
  expect(JSON.stringify(payload)).toContain("orphan");
});

test("tools are synthesized from history when the caller omits them", async () => {
  // Kiro rejects history referencing toolUses without a tools schema, even when
  // the client sent no tools on this turn.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "go" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "t1",
            name: "bash",
            arguments: { command: "ls" },
          },
        ],
      },
      {
        role: "tool",
        content: [{ type: "tool_result", toolCallId: "t1", content: "out" }],
      },
    ],
  });

  const state = conversationState(payload);
  const tools =
    state.currentMessage.userInputMessage?.userInputMessageContext?.tools;

  expect(tools?.length).toBeGreaterThan(0);
  expect(tools?.[0]?.toolSpecification?.name).toBe("bash");
});

test("tool results are placed before the next assistant turn, not at the end", async () => {
  // When the OpenAI history is:
  //   [system, user, assistant(tool_calls), tool, tool, tool, assistant(text)]
  // the tool results must appear BEFORE the second assistant, not after it.
  // Otherwise Kiro sees tool_uses with no following tool_results and returns
  // 400 TOOL_USE_RESULT_MISMATCH.
  const payload = await buildPayload({
    stream: false,
    messages: [
      { role: "user", content: [{ type: "text", text: "list files" }] },
      {
        role: "assistant",
        content: [
          {
            type: "tool_call",
            id: "t1",
            name: "bash",
            arguments: { command: "ls" },
          },
          {
            type: "tool_call",
            id: "t2",
            name: "read",
            arguments: { path: "x.ts" },
          },
          {
            type: "tool_call",
            id: "t3",
            name: "read",
            arguments: { path: "y.ts" },
          },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "t1", content: "output1" },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "t2", content: "output2" },
        ],
      },
      {
        role: "tool",
        content: [
          { type: "tool_result", toolCallId: "t3", content: "output3" },
        ],
      },
      {
        role: "assistant",
        content: [{ type: "text", text: "Here is the result" }],
      },
    ],
  });

  const state = conversationState(payload);
  const all = [...state.history, state.currentMessage];

  // Find the assistant with toolUses — its immediate successor must have toolResults
  for (let i = 0; i < all.length; i++) {
    const item = all[i];
    if (!item?.assistantResponseMessage?.toolUses?.length) continue;

    const next = all[i + 1];
    expect(next?.userInputMessage).toBeDefined();
    expect(
      next?.userInputMessage?.userInputMessageContext?.toolResults,
    ).toBeDefined();
    const results =
      next?.userInputMessage?.userInputMessageContext?.toolResults;
    expect(Array.isArray(results) ? results.length : 0).toBe(3);
    break;
  }
});

// --- Images ---

type KiroImageTurn = {
  userInputMessage?: {
    content?: string;
    images?: Array<{ format: string; source: { bytes: string } }>;
  };
};

async function buildPayloadFor(
  req: CanonicalRequest,
  model: string,
): Promise<Record<string, unknown>> {
  const get = capturePayload();
  await kiroAdapter.send(req, { apiKey: "k" }, model).catch(() => {});
  return get();
}

test("data-URL images are attached to userInputMessage.images", async () => {
  const payload = await buildPayload({
    stream: false,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "what is this?" },
          { type: "image", image: "data:image/png;base64,iVBORw0KGgo=" },
          { type: "image", image: "data:image/jpg;base64,/9j/4AAQ" },
        ],
      },
    ],
  });
  const current = conversationState(payload).currentMessage as KiroImageTurn;
  expect(current.userInputMessage?.content).toBe("what is this?");
  expect(current.userInputMessage?.images).toEqual([
    { format: "png", source: { bytes: "iVBORw0KGgo=" } },
    { format: "jpeg", source: { bytes: "/9j/4AAQ" } },
  ]);
});

test("images in earlier user turns stay on their history turn", async () => {
  const payload = await buildPayload({
    stream: false,
    messages: [
      {
        role: "user",
        content: [{ type: "image", image: "data:image/webp;base64,UklGR" }],
      },
      { role: "assistant", content: [{ type: "text", text: "a cat" }] },
      { role: "user", content: [{ type: "text", text: "thanks" }] },
    ],
  });
  const state = conversationState(payload);
  const first = state.history[0] as KiroImageTurn;
  expect(first.userInputMessage?.images?.[0]?.format).toBe("webp");
  expect(
    (state.currentMessage as KiroImageTurn).userInputMessage?.images,
  ).toBeUndefined();
});

test("remote http image URLs are replaced by a note (Kiro only accepts bytes)", async () => {
  const payload = await buildPayload({
    stream: false,
    messages: [
      {
        role: "user",
        content: [
          { type: "text", text: "hi" },
          { type: "image", image: "https://example.com/a.png" },
        ],
      },
    ],
  });
  const current = conversationState(payload).currentMessage as KiroImageTurn;
  expect(current.userInputMessage?.images).toBeUndefined();
  expect(current.userInputMessage?.content).toBe(
    "hi\n\n[1 image(s) omitted: only inline base64 images are supported]",
  );
});

test.each(["user", "tool"] as const)(
  "images next to a tool result in a %s message are attached",
  async (role) => {
    const payload = await buildPayload({
      stream: false,
      messages: [
        { role: "user", content: [{ type: "text", text: "screenshot" }] },
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "t1", name: "screenshot", arguments: {} },
          ],
        },
        {
          role,
          content: [
            {
              type: "tool_result",
              toolCallId: "t1",
              content: "done\n[image attached]",
            },
            { type: "image", image: "data:image/png;base64,AAAA" },
          ],
        },
      ],
    });
    const current = conversationState(payload).currentMessage as KiroImageTurn &
      KiroUserMessage;
    expect(current.userInputMessage?.images).toEqual([
      { format: "png", source: { bytes: "AAAA" } },
    ]);
    const tr =
      current.userInputMessage?.userInputMessageContext?.toolResults?.[0];
    expect(JSON.stringify(tr?.content)).not.toContain("AAAA");
  },
);

test("models without image input get a note instead", async () => {
  const payload = await buildPayloadFor(
    {
      stream: false,
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "hi" },
            { type: "image", image: "data:image/png;base64,AAAA" },
          ],
        },
      ],
    },
    "deepseek-3.2",
  );
  const current = conversationState(payload).currentMessage as KiroImageTurn;
  expect(current.userInputMessage?.images).toBeUndefined();
  expect(current.userInputMessage?.content).toBe(
    "hi\n\n[1 image(s) omitted: this model does not accept images]",
  );
});

test("kimi-k3 receives images", async () => {
  const payload = await buildPayloadFor(
    {
      stream: false,
      messages: [
        {
          role: "user",
          content: [{ type: "image", image: "data:image/png;base64,AAAA" }],
        },
      ],
    },
    "kimi-k3",
  );
  const current = conversationState(payload).currentMessage as KiroImageTurn;
  expect(current.userInputMessage?.images).toHaveLength(1);
  expect(current.userInputMessage?.content).toBe("");
});

// --- History pairing ---

type Messages = CanonicalRequest["messages"];

const user = (text: string): Messages[number] => ({
  role: "user",
  content: [{ type: "text", text }],
});
const assistant = (text: string): Messages[number] => ({
  role: "assistant",
  content: [{ type: "text", text }],
});
const calls = (...ids: string[]): Messages[number] => ({
  role: "assistant",
  content: ids.map((id) => ({
    type: "tool_call",
    id,
    name: "bash",
    arguments: "{}",
  })),
});
const result = (
  id: string,
  content: string,
  isError?: boolean,
): Messages[number] => ({
  role: "user",
  content: [{ type: "tool_result", toolCallId: id, content, isError }],
});

async function turnsFor(messages: Messages) {
  const state = conversationState(
    await buildPayload({ stream: false, messages }),
  );
  return [...state.history, state.currentMessage].map((turn) => ({
    user: turn.userInputMessage?.content,
    results: turn.userInputMessage?.userInputMessageContext?.toolResults?.map(
      (r) => r.toolUseId,
    ),
    assistant: (turn.assistantResponseMessage as { content?: string })?.content,
    uses: turn.assistantResponseMessage?.toolUses?.map((u) => u.toolUseId),
  }));
}

describe("history pairing", () => {
  test("results split over two user messages stay paired", async () => {
    const turns = await turnsFor([
      user("go"),
      calls("a", "b"),
      result("a", "out-a"),
      result("b", "out-b"),
    ]);
    expect(turns).toHaveLength(3);
    expect(turns[1]?.uses).toEqual(["a", "b"]);
    expect(turns[2]?.results).toEqual(["a", "b"]);
  });

  test("a call without a result becomes text", async () => {
    const turns = await turnsFor([
      user("go"),
      calls("a", "b"),
      result("a", "out-a"),
    ]);
    expect(turns[1]?.uses).toEqual(["a"]);
    expect(turns[1]?.assistant).toBe("[Tool call: bash({})]");
    expect(turns[2]?.results).toEqual(["a"]);
  });

  test("a trailing unanswered call becomes text", async () => {
    const turns = await turnsFor([user("go"), calls("a")]);
    expect(turns[1]?.uses).toBeUndefined();
    expect(turns[1]?.assistant).toBe("[Tool call: bash({})]");
    expect(turns[2]?.user).toBe("...");
  });

  test("a stray result is inlined while the valid one stays structured", async () => {
    const turns = await turnsFor([
      user("go"),
      calls("a"),
      result("a", "out-a"),
      result("ghost", "boo"),
    ]);
    expect(turns[2]?.results).toEqual(["a"]);
    expect(turns[2]?.user).toBe("[Tool Result (ghost)]\nboo");
  });

  test("adjacent turns of one role are merged", async () => {
    const turns = await turnsFor([
      user("one"),
      user("two"),
      assistant("three"),
      assistant("four"),
      user("five"),
    ]);
    expect(turns.map((t) => t.user ?? t.assistant)).toEqual([
      "one\n\ntwo",
      "three\n\nfour",
      "five",
    ]);
  });

  test("tool output is sent once", async () => {
    const payload = await buildPayload({
      stream: false,
      messages: [user("go"), calls("a"), result("a", "UNIQUE-OUTPUT")],
    });
    expect(JSON.stringify(payload).split("UNIQUE-OUTPUT")).toHaveLength(2);
    expect(
      conversationState(payload).currentMessage.userInputMessage?.content,
    ).toBe("");
  });

  test("unparsable tool arguments become an empty object", async () => {
    const payload = await buildPayload({
      stream: false,
      messages: [
        user("go"),
        {
          role: "assistant",
          content: [
            { type: "tool_call", id: "a", name: "bash", arguments: '{"x' },
          ],
        },
        result("a", "out"),
      ],
    });
    expect(
      conversationState(payload).history[1]?.assistantResponseMessage
        ?.toolUses?.[0]?.input,
    ).toEqual({});
  });

  test("an assistant-first conversation keeps the system prompt", async () => {
    const turns = await turnsFor([
      { role: "system", content: [{ type: "text", text: "SYS" }] },
      assistant("I begin"),
    ]);
    expect(turns[0]?.user).toContain("SYS");
    expect(turns[1]?.assistant).toBe("I begin");
  });

  test("failed tool results are reported as errors", async () => {
    const payload = await buildPayload({
      stream: false,
      messages: [
        user("go"),
        calls("a", "b"),
        result("a", "boom", true),
        result("b", "fine"),
      ],
    });
    expect(
      conversationState(
        payload,
      ).currentMessage.userInputMessage?.userInputMessageContext?.toolResults?.map(
        (r) => r.status,
      ),
    ).toEqual(["error", "success"]);
  });
});

// --- Tools ---

const specOf = (parameters: unknown, extra = {}) =>
  convertTools([{ name: "t", parameters, ...extra }])[0]?.toolSpecification as {
    description: string;
    inputSchema: { json: Record<string, unknown> };
  };

describe("tool specs", () => {
  test("parameters named like stripped keywords survive", () => {
    const properties = {
      not: { type: "string" },
      if: { type: "string" },
      $ref: { type: "string" },
    };
    expect(
      specOf({ type: "object", properties, required: ["not"] }).inputSchema
        .json,
    ).toEqual({ type: "object", properties, required: ["not"] });
  });

  test("root unions are flattened into one object schema", () => {
    const a = { type: "string" };
    const branch = (name: string) => ({
      properties: { id: a, [name]: a },
      required: ["id", name],
    });
    expect(
      specOf({ anyOf: [branch("x"), branch("y")] }).inputSchema.json,
    ).toEqual({
      type: "object",
      properties: { id: a, x: a, y: a },
      required: ["id"],
    });
    expect(
      specOf({ allOf: [branch("x"), branch("y")] }).inputSchema.json.required,
    ).toEqual(["id", "x", "y"]);
  });

  test("required only lists declared parameters", () => {
    expect(
      specOf({ properties: { a: {} }, required: ["a", "gone"] }).inputSchema
        .json.required,
    ).toEqual(["a"]);
  });

  test("long descriptions are truncated", () => {
    expect(
      specOf({}, { description: "x".repeat(12_000) }).description,
    ).toHaveLength(10_000);
  });

  test("a long tool name is the same in the spec and in history", async () => {
    const name = `mcp__server__${"x".repeat(62)}`;
    const messages: Messages = [
      user("go"),
      {
        role: "assistant",
        content: [{ type: "tool_call", id: "a", name, arguments: {} }],
      },
      result("a", "out"),
    ];
    // Declared by the client, then synthesized from history.
    for (const tools of [[{ name }], undefined]) {
      const state = conversationState(
        await buildPayload({ stream: false, messages, tools }),
      );
      const wire =
        state.currentMessage.userInputMessage?.userInputMessageContext
          ?.tools?.[0]?.toolSpecification?.name;
      expect(wire?.length).toBe(64);
      expect(
        state.history[1]?.assistantResponseMessage?.toolUses?.[0]?.name,
      ).toBe(wire);
    }
  });
});

// --- Model ids, limits and effort ---

test.each([
  ["claude-sonnet-4-5", "claude-sonnet-4.5"],
  ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5"],
  ["claude-opus-4-20250514", "claude-opus-4"],
  ["claude-opus-5-5", "claude-opus-5.5"],
  ["MiniMax-M2.5", "minimax-m2.5"],
  ["claude-sonnet-5", "claude-sonnet-5"],
  ["claude-sonnet-4.5", "claude-sonnet-4.5"],
  ["gpt-5.6-sol", "gpt-5.6-sol"],
  ["qwen3-coder-next", "qwen3-coder-next"],
  ["auto", "auto"],
])("model id %s is sent as %s", (model, expected) => {
  expect(normalizeModelId(model)).toBe(expected);
});

test.each([
  [undefined, 32_000],
  [0, 32_000],
  [1, 1],
  [100_000, 64_000],
])("maxTokens %p is sent as %p", async (maxTokens, expected) => {
  const payload = await buildPayload({
    stream: false,
    messages: [user("hi")],
    maxTokens,
  });
  expect(payload.inferenceConfig).toEqual({ maxTokens: expected });
});

describe("reasoning effort", () => {
  const claude = (effort: string) => ({
    output_config: { effort },
    thinking: { type: "adaptive", display: "summarized" },
  });
  const native = (effort: string) => ({ reasoning: { effort } });

  test.each([
    ["claude-sonnet-5", "high", claude("high")],
    ["claude-opus-5-5", "minimal", claude("low")],
    ["claude-opus-4.8", "xhigh", claude("xhigh")],
    ["claude-opus-4.6", "xhigh", claude("high")],
    ["gpt-5.6-sol", "max", native("max")],
    ["gpt-5.6-sol", "none", native("none")],
    ["amazon-ergo", "low", native("low")],
    ["claude-sonnet-5", "none", undefined],
    ["claude-sonnet-5", "bogus", undefined],
    ["claude-sonnet-5", undefined, undefined],
    ["claude-sonnet-4.5", "high", undefined],
    ["claude-haiku-5.5", "high", undefined],
    ["glm-5", "high", undefined],
  ])("%s with effort %p", async (model, reasoningEffort, expected) => {
    const payload = await buildPayloadFor(
      {
        stream: false,
        messages: [user("hi")],
        temperature: 0.5,
        reasoningEffort,
      },
      model,
    );
    expect(payload.additionalModelRequestFields).toEqual(expected);
    // Adaptive thinking and a temperature are mutually exclusive.
    expect(payload.inferenceConfig).toEqual({
      maxTokens: 32_000,
      ...(expected ? {} : { temperature: 0.5 }),
    });
  });
});

// --- Endpoint and identity ---

describe("request target", () => {
  async function capture(baseUrl?: string) {
    let url = "";
    let headers = new Headers();
    globalThis.fetch = (async (input: string, init: RequestInit) => {
      url = input;
      headers = new Headers(init.headers);
      return new Response("{}", { status: 400 });
    }) as unknown as typeof fetch;
    await kiroAdapter
      .send(
        { stream: false, messages: [user("hi")] },
        { apiKey: "SECRET", accountId: "acc" },
        "claude-sonnet-5",
        baseUrl,
      )
      .catch(() => {});
    return { url, headers };
  }

  test("defaults to the Amazon Q host and respects a base URL", async () => {
    expect((await capture()).url).toBe(
      "https://q.us-east-1.amazonaws.com/generateAssistantResponse",
    );
    expect((await capture("https://q.eu-central-1.amazonaws.com/")).url).toBe(
      "https://q.eu-central-1.amazonaws.com/generateAssistantResponse",
    );
  });

  test("identifies as a supported Kiro IDE version", async () => {
    const { headers } = await capture();
    const ua = headers.get("user-agent") ?? "";
    const version = /KiroIDE-(\d+\.\d+\.\d+)$/.exec(ua)?.[1] ?? "";
    // 0.12.291 is the newest release Kiro has announced a cut-off for.
    expect(Bun.semver.order(version, "0.12.291")).toBe(1);
    expect(ua).toContain("api/codewhispererstreaming#1.0.0 m/E ");
    expect(headers.get("x-amz-user-agent")).toEndWith(`KiroIDE-${version}`);
    expect(headers.get("tokentype")).toBe("API_KEY");

    const withKey = [...headers].filter(([, v]) => v.includes("SECRET"));
    expect(withKey.map(([k]) => k)).toEqual(["authorization"]);
  });
});
