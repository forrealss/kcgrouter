/**
 * OpenAI chat-completions wire format, shared by the OpenAI, MiMo and Command
 * Code adapters. `toError` turns an in-band error object into the error to throw.
 */
import { createSSEStream, parseToolArguments } from "./helpers";
import type {
  CanonicalContentPart,
  CanonicalFinishReason,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  CanonicalToolChoice,
  CanonicalUsage,
} from "./types";

type ToError = (error: unknown) => unknown;

interface ChatUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_tokens_details?: { cached_tokens?: number } | null;
}

interface ChatText {
  content?: string | null;
  refusal?: string | null;
  reasoning_content?: string | null;
  /** Some upstreams behind a gateway use this name instead. */
  reasoning?: string | null;
}

interface ChatToolCall {
  index?: number;
  id?: string;
  function?: { name?: string; arguments?: string };
}

const FINISH_REASON: Record<string, CanonicalFinishReason> = {
  stop: "stop",
  length: "length",
  tool_calls: "tool_call",
  content_filter: "content_filter",
  // MiMo cuts off an answer that keeps repeating itself.
  repetition_truncation: "length",
};

function finishReason(raw: string | null | undefined): CanonicalFinishReason {
  return FINISH_REASON[raw ?? ""] ?? "stop";
}

function parseUsage(usage: ChatUsage | null | undefined): CanonicalUsage {
  const cached = usage?.prompt_tokens_details?.cached_tokens;
  return {
    inputTokens: usage?.prompt_tokens ?? 0,
    outputTokens: usage?.completion_tokens ?? 0,
    ...(typeof cached === "number" ? { cacheReadTokens: cached } : {}),
  };
}

export function buildChatTools(req: CanonicalRequest): unknown[] | undefined {
  if (!req.tools?.length) return undefined;
  return req.tools.map((t) => ({
    type: "function",
    function: {
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    },
  }));
}

export function chatToolChoice(
  choice: CanonicalToolChoice | undefined,
): unknown {
  return typeof choice === "object"
    ? { type: "function", function: { name: choice.name } }
    : choice;
}

export function parseChatResponse(
  data: unknown,
  toError: ToError,
): CanonicalResponse {
  const res = data as {
    choices?: {
      message: ChatText & { tool_calls?: ChatToolCall[] | null };
      finish_reason?: string | null;
    }[];
    usage?: ChatUsage | null;
    error?: unknown;
  } | null;

  if (!Array.isArray(res?.choices)) {
    throw toError(res?.error || "response has no choices");
  }

  const choice = res.choices[0];
  const content: CanonicalContentPart[] = [];
  const reasoning =
    choice?.message.reasoning_content || choice?.message.reasoning;
  if (reasoning) content.push({ type: "reasoning", text: reasoning });
  const text = choice?.message.content || choice?.message.refusal;
  if (text) content.push({ type: "text", text });
  for (const tc of choice?.message.tool_calls ?? []) {
    content.push({
      type: "tool_call",
      id: tc.id ?? "",
      name: tc.function?.name ?? "",
      arguments: parseToolArguments(tc.function?.arguments),
    });
  }

  return {
    message: { role: "assistant", content },
    usage: parseUsage(res.usage),
    finishReason: finishReason(choice?.finish_reason),
  };
}

export function createChatStream(
  res: Response,
  toError: ToError,
): ReadableStream<CanonicalStreamChunk> {
  // Streaming tool calls: only the first chunk for a given index carries `id`
  // and `function.name`; later argument fragments carry just `index`. Track
  // the id per index so delta chunks can be correlated back to their start.
  // Some upstreams leave out the index or always send 0, so a new id starts a
  // new call whatever its index is.
  const idByIndex = new Map<number, string>();
  const startedIds = new Set<string>();

  return createSSEStream(res, (parsed, controller) => {
    if (parsed.error) throw toError(parsed.error);

    const choice = (
      parsed.choices as
        | {
            delta?: ChatText & { tool_calls?: ChatToolCall[] | null };
            finish_reason?: string | null;
          }[]
        | undefined
    )?.[0];
    const delta = choice?.delta;

    const reasoning = delta?.reasoning_content || delta?.reasoning;
    if (reasoning) controller.enqueue({ reasoning });

    // Forward streamed content verbatim. Trimming/normalizing per-chunk
    // collapses the whitespace that separates tokens (chunks are often a
    // single word or a lone space), which fuses words together downstream.
    const text = delta?.content || delta?.refusal;
    if (text) controller.enqueue({ delta: text });

    for (const tc of delta?.tool_calls ?? []) {
      const index = tc.index ?? 0;
      if (tc.id && tc.function?.name && !startedIds.has(tc.id)) {
        startedIds.add(tc.id);
        idByIndex.set(index, tc.id);
        controller.enqueue({
          toolCallStart: { toolCallId: tc.id, toolName: tc.function.name },
        });
      }
      // Continuation chunks carry an empty-string id (not undefined), so `||`
      // is required here — `??` would keep "" and lose the fragment.
      const toolCallId = tc.id || idByIndex.get(index);
      if (toolCallId && tc.function?.arguments) {
        controller.enqueue({
          toolCallDelta: { toolCallId, arguments: tc.function.arguments },
        });
      }
    }

    if (choice?.finish_reason) {
      controller.enqueue({ finishReason: finishReason(choice.finish_reason) });
    }
    if (parsed.usage) {
      controller.enqueue({ usage: parseUsage(parsed.usage as ChatUsage) });
    }
  });
}
