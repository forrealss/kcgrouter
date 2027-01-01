import { parseToolArguments } from "../providers/helpers";
import type {
  CacheControl,
  CanonicalContentPart,
  CanonicalFinishReason,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalToolChoice,
  CanonicalToolDefinition,
  CanonicalUsage,
} from "../providers/types";

export type SourceFormat = "openai" | "anthropic";

// --- OpenAI Format Types ---

interface ContentBlock {
  type: string;
  text?: string;
  image_url?: { url?: string };
  source?: {
    type?: string;
    media_type?: string;
    data?: string;
    url?: string;
  };
}

interface OpenAIMessage {
  role: "system" | "developer" | "user" | "assistant" | "tool";
  content?: string | ContentBlock[] | null;
  reasoning_content?: string | null;
  tool_calls?: {
    id: string;
    type: "function";
    // Some Gemini-compatible clients preserve this vendor field.
    thought_signature?: string;
    thoughtSignature?: string;
    function: {
      name: string;
      arguments: string;
      thought_signature?: string;
      thoughtSignature?: string;
    };
  }[];
  tool_call_id?: string;
}

interface OpenAIRequest {
  model?: string;
  messages: OpenAIMessage[];
  max_tokens?: number | null;
  max_completion_tokens?: number | null;
  temperature?: number;
  stream?: boolean;
  stop?: string | string[] | null;
  tool_choice?: string | { type?: string; function?: { name?: string } } | null;
  reasoning_effort?: string | null;
  reasoning?: { effort?: string | null } | null;
  tools?: {
    type: "function";
    function: { name: string; description?: string; parameters?: unknown };
  }[];
}

// --- Anthropic Format Types ---

interface AnthropicMessage {
  role: "user" | "assistant";
  content:
    | string
    | (ContentBlock & {
        id?: string;
        thinking?: string;
        tool_use_id?: string;
        name?: string;
        input?: unknown;
        content?: unknown;
        is_error?: boolean;
      })[];
}

interface AnthropicRequest {
  model?: string;
  system?: string | ContentBlock[];
  messages: AnthropicMessage[];
  max_tokens?: number;
  stop_sequences?: string[];
  tool_choice?: { type?: string; name?: string };
  output_config?: { effort?: string };
  thinking?: { type?: string; budget_tokens?: number };
  cache_control?: CacheControl;
  temperature?: number;
  stream?: boolean;
  tools?: {
    name: string;
    description?: string;
    input_schema?: unknown;
  }[];
}

// --- FormatTranslator ---

export function toCanonical(
  body: unknown,
  sourceFormat: SourceFormat,
): CanonicalRequest {
  if (sourceFormat === "openai")
    return openAIToCanonical(body as OpenAIRequest);
  if (sourceFormat === "anthropic")
    return anthropicToCanonical(body as AnthropicRequest);
  throw new Error(`Unknown source format: ${sourceFormat}`);
}

export function fromCanonical(
  response: CanonicalResponse,
  targetFormat: SourceFormat,
): unknown {
  if (targetFormat === "openai") return canonicalToOpenAI(response);
  if (targetFormat === "anthropic") return canonicalToAnthropic(response);
  throw new Error(`Unknown target format: ${targetFormat}`);
}

// --- Shared block handling ---

/** Canonical images are URL strings: base64 sources become data URLs. */
function imageFromBlock(block: ContentBlock): string | undefined {
  if (block.type === "image_url") return block.image_url?.url;
  if (block.type !== "image" || !block.source) return undefined;
  const { type, media_type, data, url } = block.source;
  if (type === "base64" && data) {
    return `data:${media_type || "image/jpeg"};base64,${data}`;
  }
  return type === "url" ? url : undefined;
}

/**
 * Tool results are plain text in canonical form, but both APIs also accept an
 * array of content blocks. Attachments are reduced to a marker so their bytes
 * never end up in the prompt as text.
 */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (content == null) return "";
  if (!Array.isArray(content)) return JSON.stringify(content);
  return content
    .map((block) => {
      if (block?.type === "text") return block.text ?? "";
      if (block?.type === "image" || block?.type === "image_url") {
        return "[image attached]";
      }
      if (block?.source && typeof block.source === "object") {
        return `[${block.type} attached]`;
      }
      return JSON.stringify(block);
    })
    .filter(Boolean)
    .join("\n");
}

/** A tool result part, followed by any images it carried. */
function toolResultParts(
  toolCallId: string,
  content: unknown,
  isError?: boolean,
): CanonicalContentPart[] {
  const images = (Array.isArray(content) ? content : [])
    .map((block) => block && imageFromBlock(block))
    .filter(Boolean)
    .map((image: string) => ({ type: "image" as const, image }));
  return [
    {
      type: "tool_result",
      toolCallId,
      content: toolResultText(content),
      ...(isError ? { isError } : {}),
    },
    ...images,
  ];
}

// --- OpenAI -> Canonical ---

function openAIToolChoice(
  choice: OpenAIRequest["tool_choice"],
): CanonicalToolChoice | undefined {
  if (choice === "auto" || choice === "none" || choice === "required") {
    return choice;
  }
  const name = typeof choice === "object" && choice?.function?.name;
  return name ? { name } : undefined;
}

function openAIToCanonical(body: OpenAIRequest): CanonicalRequest {
  if (!body.messages || !Array.isArray(body.messages)) {
    throw new Error("Invalid OpenAI request: missing messages array");
  }

  const messages: CanonicalMessage[] = body.messages.map((m) => {
    const parts: CanonicalContentPart[] = [];

    if (m.role === "assistant" && typeof m.reasoning_content === "string") {
      if (m.reasoning_content) {
        parts.push({ type: "reasoning", text: m.reasoning_content });
      }
    }

    if (m.content && m.role !== "tool") {
      if (Array.isArray(m.content)) {
        for (const block of m.content) {
          if (block.type === "text" && typeof block.text === "string") {
            parts.push({ type: "text", text: block.text });
          } else {
            const image = imageFromBlock(block);
            if (image) parts.push({ type: "image", image });
          }
        }
      } else {
        parts.push({ type: "text", text: m.content });
      }
    }

    if (m.tool_calls) {
      for (const tc of m.tool_calls) {
        let parsedArgs: unknown;
        try {
          parsedArgs = JSON.parse(tc.function.arguments || "{}");
        } catch {
          parsedArgs = tc.function.arguments;
        }
        parts.push({
          type: "tool_call",
          id: tc.id,
          name: tc.function.name,
          arguments: parsedArgs,
          thoughtSignature:
            tc.thought_signature ??
            tc.thoughtSignature ??
            tc.function.thought_signature ??
            tc.function.thoughtSignature,
        });
      }
    }

    if (m.role === "tool" && m.tool_call_id) {
      parts.push(...toolResultParts(m.tool_call_id, m.content));
    }

    // "developer" is OpenAI's newer name for the system role.
    const role = m.role === "developer" ? "system" : m.role;

    return { role, content: parts, toolCallId: m.tool_call_id };
  });

  const tools: CanonicalToolDefinition[] | undefined = body.tools?.map((t) => ({
    name: t.function.name,
    description: t.function.description,
    parameters: t.function.parameters,
  }));

  return {
    messages,
    modelHint: body.model,
    maxTokens: body.max_completion_tokens ?? body.max_tokens ?? undefined,
    temperature: body.temperature,
    stream: body.stream ?? false,
    tools,
    toolChoice: openAIToolChoice(body.tool_choice),
    stop: normalizeStop(body.stop),
    reasoningEffort:
      body.reasoning_effort ?? body.reasoning?.effort ?? undefined,
  };
}

function normalizeStop(
  stop: string | string[] | null | undefined,
): string[] | undefined {
  const list = typeof stop === "string" ? [stop] : (stop ?? []);
  return list.length > 0 ? list : undefined;
}

// --- Anthropic -> Canonical ---

function anthropicToolChoice(
  choice: AnthropicRequest["tool_choice"],
): CanonicalToolChoice | undefined {
  switch (choice?.type) {
    case "auto":
    case "none":
      return choice.type;
    case "any":
      return "required";
    case "tool":
      return choice.name ? { name: choice.name } : undefined;
    default:
      return undefined;
  }
}

/**
 * Older clients express effort as a thinking budget. Adaptive or disabled
 * thinking names no level, so the provider default applies.
 */
function anthropicEffort(body: AnthropicRequest): string | undefined {
  if (body.output_config?.effort) return body.output_config.effort;
  const budget = body.thinking?.budget_tokens ?? 0;
  if (body.thinking?.type !== "enabled" || budget <= 0) return undefined;
  if (budget >= 32_000) return "high";
  return budget >= 16_000 ? "medium" : "low";
}

function anthropicToCanonical(body: AnthropicRequest): CanonicalRequest {
  if (!body.messages || !Array.isArray(body.messages)) {
    throw new Error("Invalid Anthropic request: missing messages array");
  }

  const messages: CanonicalMessage[] = [];

  // System message
  const system: CanonicalContentPart[] = (
    typeof body.system === "string"
      ? [{ type: "text", text: body.system }]
      : (body.system ?? [])
  ).flatMap((block) =>
    block.type === "text" && block.text
      ? [{ type: "text" as const, text: block.text }]
      : [],
  );
  if (system.length > 0) messages.push({ role: "system", content: system });

  for (const m of body.messages) {
    const parts: CanonicalContentPart[] = [];

    if (typeof m.content === "string") {
      parts.push({ type: "text", text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const block of m.content) {
        if (block.type === "text" && block.text) {
          parts.push({ type: "text", text: block.text });
        } else if (block.type === "thinking" && block.thinking) {
          parts.push({ type: "reasoning", text: block.thinking });
        } else if (block.type === "image") {
          const image = imageFromBlock(block);
          if (image) parts.push({ type: "image", image });
        } else if (block.type === "tool_use" && block.id && block.name) {
          const blockWithSignature = block as typeof block & {
            thought_signature?: string;
            thoughtSignature?: string;
          };
          parts.push({
            type: "tool_call",
            id: block.id,
            name: block.name,
            arguments: block.input ?? {},
            thoughtSignature:
              blockWithSignature.thought_signature ??
              blockWithSignature.thoughtSignature,
          });
        } else if (block.type === "tool_result" && block.tool_use_id) {
          parts.push(
            ...toolResultParts(
              block.tool_use_id,
              block.content,
              block.is_error,
            ),
          );
        }
      }
    }

    messages.push({ role: m.role, content: parts });
  }

  const tools: CanonicalToolDefinition[] | undefined = body.tools?.map((t) => ({
    name: t.name,
    description: t.description,
    parameters: t.input_schema,
  }));

  return {
    messages,
    modelHint: body.model,
    maxTokens: body.max_tokens,
    temperature: body.temperature,
    stream: body.stream ?? false,
    tools,
    toolChoice: anthropicToolChoice(body.tool_choice),
    stop: normalizeStop(body.stop_sequences),
    reasoningEffort: anthropicEffort(body),
    cacheControl: body.cache_control,
  };
}

// --- Canonical -> client ---

export const OPENAI_FINISH_REASON: Record<CanonicalFinishReason, string> = {
  stop: "stop",
  length: "length",
  tool_call: "tool_calls",
  content_filter: "content_filter",
  // OpenAI has no "error" finish reason; clients expect one of the known
  // values, so fall back to "stop".
  error: "stop",
};

export const ANTHROPIC_STOP_REASON: Record<CanonicalFinishReason, string> = {
  stop: "end_turn",
  length: "max_tokens",
  tool_call: "tool_use",
  content_filter: "refusal",
  // Anthropic has no "error" stop reason; fall back to end_turn so the
  // sequence still terminates cleanly for clients that ignore `error` events.
  error: "end_turn",
};

export function toOpenAIUsage(usage: CanonicalUsage) {
  return {
    prompt_tokens: usage.inputTokens,
    completion_tokens: usage.outputTokens,
    total_tokens: usage.inputTokens + usage.outputTokens,
    ...(usage.cacheReadTokens !== undefined
      ? { prompt_tokens_details: { cached_tokens: usage.cacheReadTokens } }
      : {}),
  };
}

/** Anthropic counts cache reads and writes separately from `input_tokens`. */
export function toAnthropicUsage(usage: CanonicalUsage) {
  const { cacheReadTokens, cacheWriteTokens } = usage;
  return {
    input_tokens: Math.max(
      0,
      usage.inputTokens - (cacheReadTokens ?? 0) - (cacheWriteTokens ?? 0),
    ),
    output_tokens: usage.outputTokens,
    ...(cacheReadTokens !== undefined
      ? { cache_read_input_tokens: cacheReadTokens }
      : {}),
    ...(cacheWriteTokens !== undefined
      ? { cache_creation_input_tokens: cacheWriteTokens }
      : {}),
  };
}

function reasoningText(response: CanonicalResponse): string {
  return response.message.content
    .map((p) => (p.type === "reasoning" ? p.text : ""))
    .join("");
}

// --- Canonical -> OpenAI ---

function canonicalToOpenAI(response: CanonicalResponse): unknown {
  const content = response.message.content
    .filter((p) => p.type === "text")
    .map((p) => (p as { type: "text"; text: string }).text)
    .join("");

  const toolCalls = response.message.content
    .filter((p) => p.type === "tool_call")
    .map((p) => {
      const tc = p as {
        type: "tool_call";
        id: string;
        name: string;
        arguments: unknown;
      };
      return {
        id: tc.id,
        type: "function" as const,
        function: {
          name: tc.name,
          arguments:
            typeof tc.arguments === "string"
              ? tc.arguments || "{}"
              : JSON.stringify(tc.arguments ?? {}),
        },
      };
    });

  const reasoning = reasoningText(response);

  return {
    id: `chatcmpl-${Date.now()}`,
    object: "chat.completion",
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: content || null,
          ...(reasoning ? { reasoning_content: reasoning } : {}),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: OPENAI_FINISH_REASON[response.finishReason],
      },
    ],
    usage: toOpenAIUsage(response.usage),
  };
}

// --- Canonical -> Anthropic ---

function canonicalToAnthropic(response: CanonicalResponse): unknown {
  const contentBlocks: unknown[] = [];

  // Anthropic puts thinking before the answer.
  const thinking = reasoningText(response);
  if (thinking) contentBlocks.push({ type: "thinking", thinking });

  for (const part of response.message.content) {
    if (part.type === "text") {
      contentBlocks.push({ type: "text", text: part.text });
    } else if (part.type === "tool_call") {
      contentBlocks.push({
        type: "tool_use",
        id: part.id,
        name: part.name,
        input: parseToolArguments(part.arguments || {}),
      });
    }
  }

  return {
    id: `msg_${Date.now()}`,
    type: "message",
    role: "assistant",
    content: contentBlocks,
    stop_reason: ANTHROPIC_STOP_REASON[response.finishReason],
    usage: toAnthropicUsage(response.usage),
  };
}
