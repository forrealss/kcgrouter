import { createHash, randomUUID } from "node:crypto";
import { carryRetryMeta, fetchWithRetry, providerError } from "./retry";
import type {
  AdapterRequestOptions,
  CanonicalContentPart,
  CanonicalMessage,
  CanonicalRequest,
  CanonicalStreamChunk,
} from "./types";

// --- Message Building ---

/** Stands in for reasoning the client did not send back. */
const REASONING_PLACEHOLDER = "(prior reasoning summary unavailable)";

export interface BuildOpenAIMessagesOptions {
  /**
   * Replay assistant reasoning as `reasoning_content`. "echo" sends it when the
   * history has it; "require" also fills in a placeholder when it is missing.
   * Omitted: reasoning is not sent.
   */
  reasoning?: "echo" | "require";
}

type Part<T extends CanonicalContentPart["type"]> = Extract<
  CanonicalContentPart,
  { type: T }
>;

function partsOf<T extends CanonicalContentPart["type"]>(
  parts: CanonicalContentPart[],
  type: T,
): Part<T>[] {
  return parts.filter((p): p is Part<T> => p.type === type);
}

/** Plain string for text, content-part array once an image is involved. */
function openAIContent(
  parts: CanonicalContentPart[],
): string | unknown[] | undefined {
  if (parts.some((p) => p.type === "image")) {
    return parts.flatMap((p): unknown[] => {
      if (p.type === "text") return [{ type: "text", text: p.text }];
      if (p.type !== "image") return [];
      return [{ type: "image_url", image_url: { url: p.image } }];
    });
  }
  const texts = partsOf(parts, "text");
  return texts.length > 0 ? texts.map((p) => p.text).join("\n") : undefined;
}

/**
 * Converts a canonical request's messages into OpenAI-wire format
 * (string/array content, tool_calls, tool_call_id). Shared by every adapter
 * that speaks the OpenAI chat wire format (openai, mimo, qoder, ...).
 */
export function buildOpenAIMessages(
  req: CanonicalRequest,
  opts: BuildOpenAIMessagesOptions = {},
): unknown[] {
  const out: unknown[] = [];

  // Text and images that came with tool results go into a user message after
  // the whole run of tool messages: OpenAI rejects anything placed between an
  // assistant's tool_calls and their tool responses.
  let afterTools: CanonicalContentPart[] = [];
  const flushAfterTools = () => {
    const content = openAIContent(afterTools);
    if (content !== undefined) out.push({ role: "user", content });
    afterTools = [];
  };

  for (const m of req.messages) {
    const toolResults = partsOf(m.content, "tool_result");
    if (toolResults.length > 0) {
      for (const tr of toolResults) {
        out.push({
          role: "tool",
          tool_call_id: tr.toolCallId,
          content: tr.content,
        });
      }
      afterTools.push(...m.content);
      continue;
    }
    flushAfterTools();

    const msg: Record<string, unknown> = { role: m.role };
    const content = openAIContent(m.content);
    if (content !== undefined) msg.content = content;

    const toolCalls = partsOf(m.content, "tool_call");
    if (toolCalls.length > 0) {
      msg.tool_calls = toolCalls.map((tc) => ({
        id: tc.id,
        type: "function",
        function: {
          name: tc.name,
          arguments:
            typeof tc.arguments === "string"
              ? tc.arguments || "{}"
              : JSON.stringify(tc.arguments ?? {}),
        },
      }));
    }

    if (opts.reasoning && m.role === "assistant") {
      const reasoning = partsOf(m.content, "reasoning")
        .map((p) => p.text)
        .filter((text) => text && text !== REASONING_PLACEHOLDER)
        .join("\n");
      if (reasoning) msg.reasoning_content = reasoning;
      else if (opts.reasoning === "require") {
        msg.reasoning_content = REASONING_PLACEHOLDER;
      }
    }

    // Nothing left to send, e.g. a turn that was only thinking. A message
    // without content is rejected.
    if (Object.keys(msg).length === 1) continue;

    if (m.toolCallId) msg.tool_call_id = m.toolCallId;
    out.push(msg);
  }

  flushAfterTools();
  return out;
}

/** Splits a base64 `data:` URL; null for remote URLs and other encodings. */
export function parseDataUrl(
  image: string,
): { mediaType: string; data: string } | null {
  const match = /^data:([^;,]+);base64,(.+)$/is.exec(image.trim());
  if (!match?.[1] || !match[2]) return null;
  const mediaType = match[1].toLowerCase();
  return {
    // Not a registered type, and Anthropic rejects it.
    mediaType: mediaType === "image/jpg" ? "image/jpeg" : mediaType,
    data: match[2],
  };
}

// --- Conversation identity ---

/**
 * UUID that stays the same for every turn of one conversation, for upstreams
 * that key their prompt cache on a session id. Seeded from the local account
 * id, the leading system text and the first real user message; never from the
 * API key. Two chats with an identical opening share an id. Random when the
 * conversation has no user text or image yet.
 */
export function conversationId(req: CanonicalRequest, accountId = ""): string {
  const isOpening = (m: CanonicalMessage) =>
    m.role === "user" &&
    m.content.some((p) => p.type === "image" || (p.type === "text" && p.text));
  const first = req.messages.findIndex(isOpening);
  if (first === -1) return randomUUID();

  const seed = [
    accountId,
    ...req.messages
      .slice(0, first)
      .filter((m) => m.role === "system")
      .flatMap((m) => partsOf(m.content, "text").map((p) => p.text))
      // Claude Code puts a per-request checksum in this system block.
      .filter((text) => !text.startsWith("x-anthropic-billing-header:")),
    JSON.stringify(req.messages[first]?.content),
  ].join("\0");

  const bytes = createHash("sha256").update(seed).digest().subarray(0, 16);
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x40;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  return bytes
    .toString("hex")
    .replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, "$1-$2-$3-$4-$5");
}

// --- System Message ---

/**
 * Extracts and joins all system message text from a canonical request.
 * Returns undefined if no system messages exist.
 */
export function extractSystemText(req: CanonicalRequest): string | undefined {
  const parts: string[] = [];
  for (const m of req.messages) {
    if (m.role === "system") {
      for (const p of m.content) {
        if (p.type === "text") parts.push(p.text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

/**
 * Extracts and joins all system message text from a message array.
 * Returns undefined if no system messages exist.
 */
export function extractSystemFromMessages(
  messages: CanonicalMessage[],
): string | undefined {
  const parts: string[] = [];
  for (const m of messages) {
    if (m.role === "system") {
      for (const p of m.content) {
        if (p.type === "text") parts.push(p.text);
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : undefined;
}

// --- Tool Argument Parsing ---

/**
 * Parses tool call arguments that may arrive as a JSON string or pre-parsed object.
 * Returns the parsed object, or the original value if parsing fails.
 */
export function parseToolArguments(args: unknown): unknown {
  if (typeof args === "string") {
    try {
      return JSON.parse(args);
    } catch {
      return args;
    }
  }
  return args;
}

// --- Fetch Helpers ---

/**
 * Sends a POST request to a provider API, throwing on non-2xx responses.
 * Returns the parsed JSON response. `opts.retry` forwards the provider's
 * retry policy (if any) into fetchWithRetry; pass
 * `timeoutMs: LONG_REQUEST_TIMEOUT_MS` for non-streaming completions.
 */
export async function fetchJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  providerName: string,
  opts?: AdapterRequestOptions,
): Promise<unknown> {
  const res = await fetchWithRetry(
    url,
    {
      method: "POST",
      headers: { ...headers, ...opts?.headers },
      body: JSON.stringify(body),
    },
    { providerName, retry: opts?.retry, timeoutMs: opts?.timeoutMs },
  );

  if (!res.ok) {
    const text = await res.text();
    throw providerError(providerName, res, text);
  }

  // Carry retry metadata onto the parsed payload so the router can record how
  // many retries a successful non-streaming request went through.
  const data = await res.json();
  if (data && typeof data === "object") {
    return carryRetryMeta(data as object, res);
  }
  return data;
}

// --- SSE Stream Reader ---

export interface ChunkSink {
  enqueue(chunk: CanonicalStreamChunk): void;
}

type SSEParseCallback = (
  parsed: Record<string, unknown>,
  controller: ChunkSink,
) => void;

/**
 * Creates a ReadableStream that reads SSE events from a Response body.
 * Handles the common pattern of: read chunks -> decode -> split on newlines
 * -> filter "data:" lines -> JSON.parse -> delegate to provider-specific parser.
 *
 * Guarantees the stream closes properly even if the upstream connection drops
 * mid-event or the final chunk lacks a trailing newline, and ends at `[DONE]`
 * without waiting for the upstream to close the socket.
 *
 * Malformed JSON is skipped, but an error thrown by `parseChunk` fails the
 * stream (after the chunks before it were delivered), so throw from there to
 * report an in-band upstream error.
 */
export function createSSEStream(
  res: Response,
  parseChunk: SSEParseCallback,
): ReadableStream<CanonicalStreamChunk> {
  const reader = res.body?.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let finished = false;
  let failure: { error: unknown } | null = null;

  return new ReadableStream<CanonicalStreamChunk>({
    async pull(controller) {
      let emitted = false;
      const sink: ChunkSink = {
        enqueue(chunk) {
          emitted = true;
          controller.enqueue(chunk);
        },
      };

      // The runtime does not call pull() again after a pull that enqueued
      // nothing, so keep reading until there is output or the stream ends.
      while (reader && !finished && !failure && !emitted) {
        const { done, value } = await reader.read();
        if (value) buffer += decoder.decode(value, { stream: true });

        // Keep the (potentially incomplete) tail, except at EOF: the last
        // event may lack a trailing newline.
        const end = done ? buffer.length : buffer.lastIndexOf("\n") + 1;
        const complete = buffer.slice(0, end);
        buffer = buffer.slice(end);

        try {
          finished = processLines(complete, parseChunk, sink) || done;
        } catch (error) {
          failure = { error };
        }
        if (failure || (finished && !done)) reader.cancel().catch(() => {});
      }

      // Erroring a stream discards its queue: deliver what came first, and
      // fail on the next pull.
      if (failure && !emitted) throw failure.error;
      if (!failure && (finished || !reader)) controller.close();
    },

    cancel(reason) {
      return reader?.cancel(reason);
    },
  });
}

/** Returns true once the `[DONE]` sentinel was seen. */
function processLines(
  text: string,
  parseChunk: SSEParseCallback,
  sink: ChunkSink,
): boolean {
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    // Some providers send bare JSON lines without the "data:" prefix.
    const data = trimmed.startsWith("data:")
      ? trimmed.slice(5).trim()
      : trimmed.startsWith("{")
        ? trimmed
        : "";
    if (!data) continue;
    if (data === "[DONE]") return true;

    let parsed: unknown;
    try {
      parsed = JSON.parse(data);
    } catch {
      continue; // skip malformed chunks
    }
    if (parsed && typeof parsed === "object") {
      parseChunk(parsed as Record<string, unknown>, sink);
    }
  }
  return false;
}
