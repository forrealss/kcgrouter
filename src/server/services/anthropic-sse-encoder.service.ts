import type { CanonicalStreamChunk, CanonicalUsage } from "../providers/types";
import {
  ANTHROPIC_STOP_REASON,
  toAnthropicUsage,
} from "./format-translator.service";
import type { FrameSink } from "./sse-encoder.service";

/**
 * Serializes canonical stream chunks into Anthropic Messages API SSE bytes.
 *
 * Anthropic clients (Claude Code, the Anthropic SDK) require a stateful event
 * sequence rather than OpenAI's flat `data:` frames:
 *
 *   - `event: <type>` + `data: <json>` per frame
 *   - `message_start` announces the assistant message and its (initially
 *     empty) content array
 *   - text/tool-use/thinking content arrives as `content_block_start` →
 *     `content_block_delta` → `content_block_stop`, one block at a time,
 *     with strictly increasing block indexes
 *   - `message_delta` carries the final stop_reason + usage
 *   - `message_stop` terminates the stream (no `[DONE]` sentinel — Anthropic
 *     clients would treat that as an unknown event and may abort)
 *
 * Everything here is byte-level output; callers pipe the result straight into
 * `new Response(...)` and must not stringify it.
 */

const encoder = new TextEncoder();

export const ANTHROPIC_SSE_HEADERS: Record<string, string> = {
  "Content-Type": "text/event-stream",
  "Cache-Control": "no-cache",
  Connection: "keep-alive",
  // Proxies (nginx) otherwise buffer the whole stream and the client sees
  // nothing until completion, which defeats streaming.
  "X-Accel-Buffering": "no",
};

/** Keepalive ping for the early-stream keepalive wrapper (official Messages API `ping` event). */
export const ANTHROPIC_KEEPALIVE_FRAME: Uint8Array = encoder.encode(
  'event: ping\ndata: {"type":"ping"}\n\n',
);

/** In-band error frame for failures after the stream has already started. */
export const ANTHROPIC_ERROR_FRAME: Uint8Array = encoder.encode(
  'event: error\ndata: {"type":"error","error":{"type":"api_error","message":"Upstream stream failed before completion."}}\n\n',
);

function frame(event: string, payload: unknown): Uint8Array {
  return encoder.encode(
    `event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`,
  );
}

function newMessageId(): string {
  return `msg_${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}

function messageStartBytes(model: string, messageId: string): Uint8Array {
  return frame("message_start", {
    type: "message_start",
    message: {
      id: messageId,
      type: "message",
      role: "assistant",
      model,
      content: [],
      stop_reason: null,
      stop_sequence: null,
      // Real usage arrives with message_delta; 0s keep the initial payload
      // spec-conformant (input_tokens is required by the Messages API).
      usage: { input_tokens: 0, output_tokens: 0 },
    },
  });
}

function contentBlockStartBytes(
  index: number,
  contentBlock: {
    type: string;
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: unknown;
  },
): Uint8Array {
  return frame("content_block_start", {
    type: "content_block_start",
    index,
    content_block: contentBlock,
  });
}

function contentBlockDeltaBytes(
  index: number,
  delta: {
    type: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
  },
): Uint8Array {
  return frame("content_block_delta", {
    type: "content_block_delta",
    index,
    delta,
  });
}

function contentBlockStopBytes(index: number): Uint8Array {
  return frame("content_block_stop", { type: "content_block_stop", index });
}

function messageDeltaBytes(
  stopReason: string,
  usage: CanonicalUsage,
): Uint8Array {
  return frame("message_delta", {
    type: "message_delta",
    delta: { stop_reason: stopReason, stop_sequence: null },
    usage: toAnthropicUsage(usage),
  });
}

function messageStopBytes(): Uint8Array {
  return frame("message_stop", { type: "message_stop" });
}

export interface AnthropicEncodeOptions {
  model: string;
}

/**
 * Wraps a canonical chunk stream into Anthropic Messages SSE bytes,
 * guaranteeing the message_start → … → message_stop contract even when the
 * source stream is empty or fails midway.
 *
 * `onComplete` runs exactly once. It receives an error when the source failed
 * before finishing; a client disconnect is reported without one.
 *
 * When `collectedChunks` is provided, each chunk is pushed into it for
 * post-stream usage recording — avoids an extra collecting-reader wrapper.
 */
export function encodeAnthropicStream(
  source: ReadableStream<CanonicalStreamChunk>,
  options: AnthropicEncodeOptions,
  onComplete?: (usage: CanonicalUsage, error?: unknown) => void,
  collectedChunks?: CanonicalStreamChunk[],
): ReadableStream<Uint8Array> {
  const messageId = newMessageId();

  let messageStartSent = false;
  let finishSent = false;
  /**
   * Set once the source reports a finish reason; content after it is ignored.
   * message_delta waits for the end of the stream because upstreams send the
   * usage it carries after the finish reason.
   */
  let stopReason: string | null = null;
  const usage: CanonicalUsage = { inputTokens: 0, outputTokens: 0 };

  // Anthropic content blocks are strictly sequential: a block must stop
  // before the next index starts. Track the single open text/thinking block
  // plus every open tool block (keyed by tool call id for delta correlation).
  let textBlockIndex: number | null = null;
  let thinkingBlockIndex: number | null = null;
  const toolBlockIndexByCallId = new Map<string, number>();
  let nextBlockIndex = 0;

  function stopOpenBlocks(controller: FrameSink) {
    if (thinkingBlockIndex !== null) {
      controller.enqueue(contentBlockStopBytes(thinkingBlockIndex));
      thinkingBlockIndex = null;
    }
    if (textBlockIndex !== null) {
      controller.enqueue(contentBlockStopBytes(textBlockIndex));
      textBlockIndex = null;
    }
    for (const blockIndex of toolBlockIndexByCallId.values()) {
      controller.enqueue(contentBlockStopBytes(blockIndex));
    }
    toolBlockIndexByCallId.clear();
  }

  /** Emits message_delta + message_stop. Safe to call once; idempotent. */
  function finish(controller: FrameSink) {
    if (finishSent) return;
    if (!messageStartSent) {
      controller.enqueue(messageStartBytes(options.model, messageId));
      messageStartSent = true;
    }
    finishSent = true;
    stopOpenBlocks(controller);
    controller.enqueue(messageDeltaBytes(stopReason ?? "end_turn", usage));
    controller.enqueue(messageStopBytes());
  }

  function encode(chunk: CanonicalStreamChunk, controller: FrameSink) {
    collectedChunks?.push(chunk);

    if (!messageStartSent) {
      controller.enqueue(messageStartBytes(options.model, messageId));
      messageStartSent = true;
    }

    if (chunk.usage) Object.assign(usage, chunk.usage);
    if (stopReason !== null) return;

    // Thinking / reasoning block — opened by `reasoning` chunks (which may
    // carry an empty string to signal a block start).
    if (chunk.reasoning !== undefined) {
      if (textBlockIndex !== null) {
        controller.enqueue(contentBlockStopBytes(textBlockIndex));
        textBlockIndex = null;
      }
      if (thinkingBlockIndex === null) {
        thinkingBlockIndex = nextBlockIndex++;
        controller.enqueue(
          contentBlockStartBytes(thinkingBlockIndex, {
            type: "thinking",
            thinking: "",
          }),
        );
      }
      if (chunk.reasoning !== "") {
        controller.enqueue(
          contentBlockDeltaBytes(thinkingBlockIndex, {
            type: "thinking_delta",
            thinking: chunk.reasoning,
          }),
        );
      }
    }

    // Text content.
    if (chunk.delta) {
      if (thinkingBlockIndex !== null) {
        controller.enqueue(contentBlockStopBytes(thinkingBlockIndex));
        thinkingBlockIndex = null;
      }
      if (textBlockIndex === null) {
        textBlockIndex = nextBlockIndex++;
        controller.enqueue(
          contentBlockStartBytes(textBlockIndex, { type: "text", text: "" }),
        );
      }
      controller.enqueue(
        contentBlockDeltaBytes(textBlockIndex, {
          type: "text_delta",
          text: chunk.delta,
        }),
      );
    }

    // Tool call start.
    if (chunk.toolCallStart) {
      if (thinkingBlockIndex !== null) {
        controller.enqueue(contentBlockStopBytes(thinkingBlockIndex));
        thinkingBlockIndex = null;
      }
      if (textBlockIndex !== null) {
        controller.enqueue(contentBlockStopBytes(textBlockIndex));
        textBlockIndex = null;
      }
      const { toolCallId, toolName } = chunk.toolCallStart;
      if (!toolBlockIndexByCallId.has(toolCallId)) {
        const blockIndex = nextBlockIndex++;
        toolBlockIndexByCallId.set(toolCallId, blockIndex);
        controller.enqueue(
          contentBlockStartBytes(blockIndex, {
            type: "tool_use",
            id: toolCallId,
            name: toolName,
            input: {},
          }),
        );
      }
    }

    // Tool call argument fragments.
    if (chunk.toolCallDelta) {
      const { toolCallId, arguments: args } = chunk.toolCallDelta;
      const blockIndex = toolBlockIndexByCallId.get(toolCallId);
      if (blockIndex !== undefined && args) {
        controller.enqueue(
          contentBlockDeltaBytes(blockIndex, {
            type: "input_json_delta",
            partial_json: args,
          }),
        );
      }
    }

    if (chunk.finishReason) {
      stopReason = ANTHROPIC_STOP_REASON[chunk.finishReason];
      stopOpenBlocks(controller);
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
            finish(controller);
            settle(controller);
            return;
          }
          encode(value, sink);
        }
      } catch (err) {
        if (closed) return;
        // A connection dropped after the finish reason loses at most the usage;
        // the answer itself is complete.
        if (stopReason !== null) {
          finish(controller);
          settle(controller);
          return;
        }
        // Keep the sequence well-formed even when the upstream dies before
        // its first chunk: message_start must precede any error frame.
        if (!messageStartSent) {
          controller.enqueue(messageStartBytes(options.model, messageId));
          messageStartSent = true;
        }
        const message = err instanceof Error ? err.message : "Stream error";
        controller.enqueue(
          frame("error", {
            type: "error",
            error: { type: "api_error", message },
          }),
        );
        // Some clients ignore `error` events and only close on
        // message_stop; send it so the stream always terminates.
        finish(controller);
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
