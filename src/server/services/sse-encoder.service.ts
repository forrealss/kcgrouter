import type { CanonicalStreamChunk, CanonicalUsage } from "../providers/types";
import {
  OPENAI_FINISH_REASON,
  toOpenAIUsage,
} from "./format-translator.service";

/**
 * Serializes canonical stream chunks into OpenAI-compatible SSE bytes.
 *
 * Clients (opencode, the OpenAI SDK, @ai-sdk/openai-compatible) require:
 *   - each event framed as `data: <json>\n\n`
 *   - the first chunk to announce the assistant role
 *   - a terminating `data: [DONE]\n\n`, without which they hang until timeout
 *
 * Everything here is byte-level output; callers pipe the result straight into
 * `new Response(...)` and must not stringify it.
 */

const encoder = new TextEncoder();

export const OPENAI_SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  // Proxies (nginx) otherwise buffer the whole stream and the client sees
  // nothing until completion, which defeats streaming.
  "X-Accel-Buffering": "no",
};

export interface FrameSink {
  enqueue(bytes: Uint8Array): void;
}

interface ChunkDelta {
  role?: "assistant";
  content?: string;
}

export interface OpenAIChunkMeta {
  id: string;
  model: string;
  created: number;
}

export function newChunkMeta(model: string): OpenAIChunkMeta {
  return {
    id: `chatcmpl-${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`,
    model,
    created: Math.floor(Date.now() / 1000),
  };
}

function buildChunk(
  meta: OpenAIChunkMeta,
  delta: ChunkDelta,
  finishReason: string | null,
): string {
  return JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: finishReason }],
  });
}

function buildToolChunk(
  meta: OpenAIChunkMeta,
  delta: {
    tool_calls?: Array<{
      index: number;
      id?: string;
      type?: "function";
      function?: { name?: string; arguments?: string };
    }>;
  },
): string {
  return JSON.stringify({
    id: meta.id,
    object: "chat.completion.chunk",
    created: meta.created,
    model: meta.model,
    choices: [{ index: 0, delta, finish_reason: null }],
  });
}

function frame(payload: string): Uint8Array {
  return encoder.encode(`data: ${payload}\n\n`);
}

/** The sentinel that lets clients close the connection instead of timing out. */
export function doneBytes(): Uint8Array {
  return encoder.encode("data: [DONE]\n\n");
}

export function roleChunkBytes(meta: OpenAIChunkMeta): Uint8Array {
  return frame(buildChunk(meta, { role: "assistant" }, null));
}

export function contentChunkBytes(
  meta: OpenAIChunkMeta,
  text: string,
): Uint8Array {
  return frame(buildChunk(meta, { content: text }, null));
}

export function finishChunkBytes(
  meta: OpenAIChunkMeta,
  finishReason: NonNullable<CanonicalStreamChunk["finishReason"]>,
): Uint8Array {
  return frame(buildChunk(meta, {}, OPENAI_FINISH_REASON[finishReason]));
}

/**
 * Emitted only when the client asked for usage via
 * `stream_options.include_usage`. OpenAI sends it as a final chunk with an
 * empty `choices` array.
 */
export function usageChunkBytes(
  meta: OpenAIChunkMeta,
  usage: CanonicalUsage,
): Uint8Array {
  return frame(
    JSON.stringify({
      id: meta.id,
      object: "chat.completion.chunk",
      created: meta.created,
      model: meta.model,
      choices: [],
      usage: toOpenAIUsage(usage),
    }),
  );
}

/**
 * Errors surfaced after the stream has already started. The HTTP status is
 * committed at that point, so the failure has to travel in-band or the client
 * just sees a truncated response with no explanation.
 */
export function errorChunkBytes(message: string): Uint8Array {
  return frame(
    JSON.stringify({
      error: { message, type: "server_error", code: "upstream_error" },
    }),
  );
}

export interface EncodeOptions {
  model: string;
  includeUsage: boolean;
}

/**
 * Wraps a canonical chunk stream into OpenAI SSE bytes, guaranteeing the
 * role-first / [DONE]-last contract even when the source stream is empty or
 * fails midway.
 *
 * `onComplete` runs exactly once. It receives an error when the source failed
 * before finishing; a client disconnect is reported without one.
 *
 * When `collectedChunks` is provided, each chunk is pushed into it for
 * post-stream usage recording — avoids an extra collecting-reader wrapper.
 */
export function encodeOpenAIStream(
  source: ReadableStream<CanonicalStreamChunk>,
  options: EncodeOptions,
  onComplete?: (usage: CanonicalUsage, error?: unknown) => void,
  collectedChunks?: CanonicalStreamChunk[],
): ReadableStream<Uint8Array> {
  const meta = newChunkMeta(options.model);

  let roleSent = false;
  let finishSent = false;
  const usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };
  let toolIndex = 0;
  const toolIndexById = new Map<string, number>();
  /** Started tool calls that have not received any argument text yet. */
  const emptyToolIds = new Set<string>();

  const toolArgumentsBytes = (index: number, args: string) =>
    frame(
      buildToolChunk(meta, {
        tool_calls: [{ index, function: { arguments: args } }],
      }),
    );

  /** Emits the finish chunk; a call without input still needs valid JSON. */
  function finish(
    controller: FrameSink,
    reason: NonNullable<CanonicalStreamChunk["finishReason"]>,
  ) {
    for (const id of emptyToolIds) {
      const index = toolIndexById.get(id);
      if (index != null) controller.enqueue(toolArgumentsBytes(index, "{}"));
    }
    emptyToolIds.clear();
    controller.enqueue(finishChunkBytes(meta, reason));
    finishSent = true;
  }

  function encode(chunk: CanonicalStreamChunk, controller: FrameSink) {
    collectedChunks?.push(chunk);
    if (!roleSent) {
      controller.enqueue(roleChunkBytes(meta));
      roleSent = true;
    }

    if (chunk.usage) Object.assign(usage, chunk.usage);

    if (chunk.toolCallStart) {
      const { toolCallId, toolName } = chunk.toolCallStart;
      let idx = toolIndexById.get(toolCallId);
      if (idx == null) {
        idx = toolIndex++;
        toolIndexById.set(toolCallId, idx);
        emptyToolIds.add(toolCallId);
      }
      controller.enqueue(
        frame(
          buildToolChunk(meta, {
            tool_calls: [
              {
                index: idx,
                id: toolCallId,
                type: "function",
                function: { name: toolName, arguments: "" },
              },
            ],
          }),
        ),
      );
    }

    if (chunk.toolCallDelta) {
      const { toolCallId, arguments: args } = chunk.toolCallDelta;
      const idx = toolIndexById.get(toolCallId);
      if (idx != null && args) {
        emptyToolIds.delete(toolCallId);
        controller.enqueue(toolArgumentsBytes(idx, args));
      }
    }

    if (chunk.delta) {
      controller.enqueue(contentChunkBytes(meta, chunk.delta));
    }

    if (chunk.reasoning) {
      const delta: Record<string, unknown> = {};
      if (!roleSent) {
        delta.role = "assistant";
        roleSent = true;
      }
      delta.reasoning_content = chunk.reasoning;
      controller.enqueue(
        frame(
          JSON.stringify({
            id: meta.id,
            object: "chat.completion.chunk",
            created: meta.created,
            model: meta.model,
            choices: [{ index: 0, delta, finish_reason: null }],
          }),
        ),
      );
    }

    if (chunk.finishReason && !finishSent) {
      finish(controller, chunk.finishReason);
    }
  }

  const reader = source.getReader();
  let closed = false;

  function settle(
    controller: ReadableStreamDefaultController<Uint8Array>,
    error?: unknown,
  ) {
    if (closed) return;
    closed = true;
    if (options.includeUsage) {
      controller.enqueue(usageChunkBytes(meta, usage));
    }
    controller.enqueue(doneBytes());
    controller.close();
    onComplete?.(usage, error);
  }

  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      let emitted = false;
      const sink: FrameSink = {
        enqueue(bytes) {
          emitted = true;
          controller.enqueue(bytes);
        },
      };

      try {
        // Frames go straight to the client's stream. In a pipe, a failing
        // source would discard the ones still queued. Not every chunk yields a
        // frame, and pull() is not called again after one that enqueued none.
        while (!emitted) {
          const { done, value } = await reader.read();
          if (closed) return;
          if (done) {
            if (!finishSent) {
              if (!roleSent) controller.enqueue(roleChunkBytes(meta));
              finish(controller, "stop");
            }
            settle(controller);
            return;
          }
          encode(value, sink);
        }
      } catch (err) {
        if (closed) return;
        // A connection dropped after the finish reason loses at most the usage;
        // the answer itself is complete.
        if (finishSent) {
          settle(controller);
          return;
        }
        const message = err instanceof Error ? err.message : "Stream error";
        controller.enqueue(errorChunkBytes(message));
        settle(controller, err);
      }
    },

    cancel(reason) {
      if (closed) return;
      closed = true;
      reader.cancel(reason).catch(() => {});
      onComplete?.(usage);
    },
  });
}
