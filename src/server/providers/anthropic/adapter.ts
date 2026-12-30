import {
  createSSEStream,
  fetchJson,
  parseDataUrl,
  parseToolArguments,
} from "../helpers";
import {
  carryRetryMeta,
  fetchWithRetry,
  inBandError,
  LONG_REQUEST_TIMEOUT_MS,
  providerError,
} from "../retry";
import type {
  CanonicalContentPart,
  CanonicalFinishReason,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  CanonicalUsage,
  ProviderAdapter,
} from "../types";

// --- Messages ---

interface AnthropicMessage {
  role: "user" | "assistant";
  blocks: { type: string; text?: string }[];
}

function toBlock(part: CanonicalContentPart): AnthropicMessage["blocks"] {
  switch (part.type) {
    case "text":
      // The API rejects blank text blocks.
      return part.text.trim() ? [{ type: "text", text: part.text }] : [];
    case "image": {
      const inline = parseDataUrl(part.image);
      const source = inline
        ? { type: "base64", media_type: inline.mediaType, data: inline.data }
        : { type: "url", url: part.image };
      return [{ type: "image", source } as { type: string }];
    }
    case "tool_call": {
      const input = parseToolArguments(part.arguments);
      return [
        {
          type: "tool_use",
          id: part.id,
          name: part.name,
          // Anything but an object is rejected.
          input: input && typeof input === "object" ? input : {},
        } as { type: string },
      ];
    }
    case "tool_result":
      return [
        {
          type: "tool_result",
          tool_use_id: part.toolCallId,
          content: part.content,
          ...(part.isError ? { is_error: true } : {}),
        } as { type: string },
      ];
    case "reasoning":
      // Unsigned thinking cannot be replayed; dropping all of it is allowed.
      return [];
  }
}

/** Index of the first message that is not part of the opening system prompt. */
function conversationStart(req: CanonicalRequest): number {
  const start = req.messages.findIndex((m) => m.role !== "system");
  return start === -1 ? req.messages.length : start;
}

/**
 * The opening system messages, one block per text part: Anthropic drops the
 * whole block that starts with Claude Code's billing header, so nothing may be
 * joined to it.
 */
function buildSystem(req: CanonicalRequest): unknown {
  const blocks = req.messages
    .slice(0, conversationStart(req))
    .flatMap((m) => m.content.filter((p) => p.type === "text"))
    .flatMap(toBlock);
  return blocks.length > 1 ? blocks : blocks[0]?.text;
}

/**
 * A system message from the middle of the conversation, as part of a user turn.
 * Moving it into the system prompt would invalidate the cached conversation,
 * and only some models take the system role here.
 */
function toReminder(part: CanonicalContentPart): AnthropicMessage["blocks"] {
  return toBlock(part).map((block) => ({
    ...block,
    text: `<system-reminder>\n${block.text}\n</system-reminder>`,
  }));
}

/**
 * Only user and assistant roles exist here, so OpenAI "tool" messages become
 * user turns. Consecutive turns of one role are merged, because the results of
 * parallel tool calls must share a single message.
 */
function buildMessages(req: CanonicalRequest): unknown[] {
  const messages: AnthropicMessage[] = [];

  for (const m of req.messages.slice(conversationStart(req))) {
    const blocks = m.content.flatMap(
      m.role === "system" ? toReminder : toBlock,
    );
    if (blocks.length === 0) continue;

    const role = m.role === "assistant" ? "assistant" : "user";
    const last = messages.at(-1);
    if (last?.role === role) last.blocks.push(...blocks);
    else messages.push({ role, blocks });
  }

  return messages.map(({ role, blocks }) => {
    const [only] = blocks;
    if (blocks.length === 1 && only?.type === "text") {
      return { role, content: only.text };
    }
    // Tool results must come before anything else in a user message.
    const isResult = (b: { type: string }) => b.type === "tool_result";
    return {
      role,
      content: [
        ...blocks.filter(isResult),
        ...blocks.filter((b) => !isResult(b)),
      ],
    };
  });
}

// --- Request body ---

const DEFAULT_BASE_URL = "https://api.anthropic.com";

/** Accepts a base URL with or without a trailing `/v1` or `/v1/messages`. */
function buildUrl(baseUrl: string): string {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1(\/messages)?$/, "");
  return `${root}/v1/messages`;
}

function headers(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    "x-api-key": apiKey,
    "anthropic-version": "2023-06-01",
  };
}

/** Claude 4.7 and later reject every temperature except the default. */
const REJECTS_TEMPERATURE =
  /claude-(fable|mythos|([a-z]+-)?(4[-.][7-9]|[5-9])(?!\d))/i;

/** Claude models that can write 64K tokens; older ones reject that limit. */
const LONG_OUTPUT = /claude-(?!3|opus-4(?![-.][5-9]))/i;

const REJECTS_FORCED_TOOL =
  /claude-((opus|sonnet)-5[-.][56]|(fable|mythos)-5[-.][12])(?!\d)/i;

const NO_EFFORT = /claude-(3|haiku-4|sonnet-4(?![-.]6)|opus-4(?![-.][5-9]))/i;

function buildTemperature(
  model: string,
  temperature: number | undefined,
): number | undefined {
  if (temperature === undefined || !/claude/i.test(model)) return temperature;
  // OpenAI clients use a 0-2 range.
  return REJECTS_TEMPERATURE.test(model) ? undefined : Math.min(temperature, 1);
}

/** `output_config.effort` for the client's level, or undefined to omit it. */
function buildEffort(
  model: string,
  effort: string | undefined,
): string | undefined {
  if (!/claude/i.test(model) || NO_EFFORT.test(model)) return undefined;
  switch (effort) {
    case "none":
    case "minimal":
      return "low";
    case "low":
    case "medium":
    case "high":
      return effort;
    case "xhigh":
      return /-4[-.][56](?!\d)/.test(model) ? "high" : effort;
    case "max":
      return /opus-4[-.]5(?!\d)/i.test(model) ? "high" : effort;
    default:
      return undefined;
  }
}

function buildToolChoice(
  model: string,
  choice: CanonicalRequest["toolChoice"],
): unknown {
  if (!choice) return undefined;
  if (choice === "auto" || choice === "none") return { type: choice };
  if (REJECTS_FORCED_TOOL.test(model)) return { type: "auto" };
  return choice === "required"
    ? { type: "any" }
    : { type: "tool", name: choice.name };
}

function buildBody(
  req: CanonicalRequest,
  model: string,
  url: string,
  stream: boolean,
): Record<string, unknown> {
  const effort = buildEffort(model, req.reasoningEffort);
  // Blank stop sequences (an OpenAI client's "\n") are rejected.
  const stop = req.stop?.filter((s) => s.trim());
  const official = new URL(url).hostname === "api.anthropic.com";

  // Undefined fields are left out by JSON.stringify.
  return {
    model,
    system: buildSystem(req),
    messages: buildMessages(req),
    // Thinking counts towards the limit, so a small default cuts answers off.
    max_tokens: req.maxTokens ?? (LONG_OUTPUT.test(model) ? 64_000 : 4096),
    stream,
    temperature: buildTemperature(model, req.temperature),
    stop_sequences: stop?.length ? stop : undefined,
    output_config: effort ? { effort } : undefined,
    // Caches the whole prompt prefix and moves forward with every turn.
    // Compatible hosts may not know the top-level field.
    cache_control: official
      ? (req.cacheControl ?? { type: "ephemeral" })
      : undefined,
    ...(req.tools?.length
      ? {
          tools: req.tools.map((t) => ({
            name: t.name,
            description: t.description,
            input_schema: t.parameters ?? { type: "object", properties: {} },
          })),
          tool_choice: buildToolChoice(model, req.toolChoice),
        }
      : {}),
  };
}

// --- Responses ---

const STOP_REASON_MAP: Record<string, CanonicalFinishReason> = {
  end_turn: "stop",
  stop_sequence: "stop",
  max_tokens: "length",
  model_context_window_exceeded: "length",
  tool_use: "tool_call",
  refusal: "content_filter",
};

interface AnthropicUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

interface StopInfo {
  stop_reason?: string | null;
  /** Set on refusals, which can have no content at all. */
  stop_details?: { explanation?: string | null } | null;
}

/** `input_tokens` leaves out cached tokens; the canonical count has them. */
function toUsage(usage: AnthropicUsage | null | undefined): CanonicalUsage {
  const cacheRead = usage?.cache_read_input_tokens ?? 0;
  const cacheWrite = usage?.cache_creation_input_tokens ?? 0;
  return {
    inputTokens: (usage?.input_tokens ?? 0) + cacheRead + cacheWrite,
    outputTokens: usage?.output_tokens ?? 0,
    ...(cacheRead ? { cacheReadTokens: cacheRead } : {}),
    ...(cacheWrite ? { cacheWriteTokens: cacheWrite } : {}),
  };
}

function refusalText(stop: StopInfo): string | undefined {
  if (stop.stop_reason !== "refusal") return undefined;
  return stop.stop_details?.explanation || undefined;
}

function parseAnthropicResponse(data: unknown): CanonicalResponse {
  const res = data as StopInfo & {
    error?: unknown;
    content?: {
      type: string;
      text?: string;
      thinking?: string;
      id?: string;
      name?: string;
      input?: unknown;
    }[];
    usage?: AnthropicUsage;
  };

  // Some compatible hosts report failures as a 200 with an error body.
  if (!res.content) {
    throw inBandError("Anthropic", res.error ?? "response has no content");
  }

  const parts: CanonicalContentPart[] = [];
  for (const block of res.content) {
    if (block.type === "text" && block.text) {
      parts.push({ type: "text", text: block.text });
    } else if (block.type === "thinking" && block.thinking) {
      parts.push({ type: "reasoning", text: block.thinking });
    } else if (block.type === "tool_use" && block.id && block.name) {
      parts.push({
        type: "tool_call",
        id: block.id,
        name: block.name,
        arguments: block.input ?? {},
      });
    }
  }

  const refusal = refusalText(res);
  if (refusal && !parts.some((p) => p.type !== "reasoning")) {
    parts.push({ type: "text", text: refusal });
  }

  return {
    message: { role: "assistant", content: parts },
    usage: toUsage(res.usage),
    finishReason: STOP_REASON_MAP[res.stop_reason ?? ""] ?? "stop",
  };
}

function readStream(res: Response): ReadableStream<CanonicalStreamChunk> {
  // message_start carries the input side of the usage and message_delta the
  // output side, sometimes with updated input counts, so merge the two.
  const usage: AnthropicUsage = {};
  const mergeUsage = (update: AnthropicUsage | null | undefined) => {
    for (const [key, value] of Object.entries(update ?? {})) {
      // Counts are cumulative: a zero or null never replaces a real one.
      if (value) usage[key as keyof AnthropicUsage] = value;
    }
  };
  // content_block events are correlated by index: tool_use blocks start with
  // an id/name, while input_json_delta fragments reference the index.
  const toolCallIdsByBlockIndex = new Map<number, string>();
  let sawContent = false;

  return createSSEStream(res, (parsed, controller) => {
    if (parsed.type === "error" || parsed.error) {
      throw inBandError("Anthropic", parsed.error ?? "stream error");
    }

    if (parsed.type === "message_start") {
      const message = parsed.message as { usage?: AnthropicUsage } | undefined;
      mergeUsage(message?.usage);
      return;
    }

    if (parsed.type === "content_block_start") {
      const block = parsed.content_block as {
        type: string;
        id?: string;
        name?: string;
      };
      const index = parsed.index as number;

      if (block?.type === "tool_use" && block.id && block.name) {
        sawContent = true;
        toolCallIdsByBlockIndex.set(index, block.id);
        controller.enqueue({
          toolCallStart: { toolCallId: block.id, toolName: block.name },
        });
      } else if (block?.type === "thinking") {
        // Empty reasoning chunk opens a thinking block downstream.
        controller.enqueue({ reasoning: "" });
      }
      return;
    }

    if (parsed.type === "content_block_delta") {
      const delta = parsed.delta as {
        type?: string;
        text?: string;
        thinking?: string;
        partial_json?: string;
      };
      const index = parsed.index as number;

      if (delta?.type === "text_delta" && delta.text) {
        sawContent = true;
        controller.enqueue({ delta: delta.text });
      } else if (delta?.type === "thinking_delta" && delta.thinking) {
        controller.enqueue({ reasoning: delta.thinking });
      } else if (delta?.type === "input_json_delta" && delta.partial_json) {
        const toolCallId = toolCallIdsByBlockIndex.get(index);
        if (toolCallId) {
          controller.enqueue({
            toolCallDelta: { toolCallId, arguments: delta.partial_json },
          });
        }
      }
      return;
    }

    if (parsed.type === "message_delta") {
      const delta = (parsed.delta ?? {}) as StopInfo;
      const refusal = refusalText(delta);
      if (refusal && !sawContent) controller.enqueue({ delta: refusal });
      if (delta.stop_reason) {
        controller.enqueue({
          delta: "",
          finishReason: STOP_REASON_MAP[delta.stop_reason] ?? "stop",
        });
      }

      if (parsed.usage) {
        mergeUsage(parsed.usage as AnthropicUsage);
        controller.enqueue({ delta: "", usage: toUsage(usage) });
      }
    }
  });
}

export const anthropicAdapter: ProviderAdapter = {
  transport: "anthropic",

  async send(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<CanonicalResponse> {
    const url = buildUrl(baseUrl ?? DEFAULT_BASE_URL);
    const data = await fetchJson(
      url,
      headers(credential.apiKey),
      buildBody(req, model, url, false),
      "Anthropic",
      { ...opts, timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
    return carryRetryMeta(parseAnthropicResponse(data), data);
  },

  async sendStream(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<ReadableStream<CanonicalStreamChunk>> {
    const url = buildUrl(baseUrl ?? DEFAULT_BASE_URL);
    const res = await fetchWithRetry(
      url,
      {
        method: "POST",
        headers: { ...headers(credential.apiKey), ...opts?.headers },
        body: JSON.stringify(buildBody(req, model, url, true)),
      },
      {
        providerName: "Anthropic",
        retry: opts?.retry,
        timeoutMs: opts?.timeoutMs,
      },
    );

    if (!res.ok) {
      const text = await res.text();
      throw providerError("Anthropic", res, text);
    }

    return carryRetryMeta(readStream(res), res);
  },
};
