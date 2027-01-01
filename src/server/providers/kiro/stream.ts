/**
 * Kiro response handler, used for streaming and non-streaming requests.
 *
 * Kiro uses AWS EventStream (binary frames) instead of SSE. The connection
 * stays open after the turn ends, so termination is detected by specific
 * frame types (metadataEvent, meteringEvent, messageStopEvent) rather than EOF.
 */
import type { ChunkSink } from "../helpers";
import { ProviderError } from "../retry";
import type { CanonicalFinishReason, CanonicalStreamChunk } from "../types";
import { ByteQueue, type EventFrame, parseEventFrame } from "./eventstream";
import { extractReasoningText } from "./reasoning";
import {
  flushPendingThinking,
  type KiroThinkingState,
  splitInlineThinking,
} from "./thinking";
import { KIRO_DEBUG } from "./types";
import {
  estimateKiroUsage,
  type KiroTokenUsage,
  parseKiroMetering,
  parseKiroTokenUsage,
} from "./usage";

/** How long to wait for a usage frame that trails the terminal one. */
const TRAILER_WAIT_MS = 500;

/** Prelude (12 bytes) plus message CRC (4 bytes). */
const MIN_FRAME_LENGTH = 16;
const MAX_FRAME_LENGTH = 16 * 1024 * 1024;

const EOF = { done: true, value: undefined } as const;

export interface KiroStreamOptions {
  /** Used for the token-usage fallback estimate. */
  contextWindow?: number;
  /** Wire tool name to the client's name. */
  toolNames?: Map<string, string>;
}

/** State shared across frame handling, queue draining, and finalization. */
interface StreamState {
  queue: ByteQueue;
  thinkingState: KiroThinkingState;
  toolNames: Map<string, string>;
  usage: KiroTokenUsage | null;
  contextUsagePercentage: number;
  outputChars: number;
  stopSeen: boolean;
  meteringSeen: boolean;
  stopReason: string;
  startedTools: Set<string>;
  anonymousTools: number;
  bufferedObjectArgs: Map<string, string>;
  emittedToolArgs: Map<string, string>;
}

function emitText(state: StreamState, sink: ChunkSink, text: string): void {
  if (!text) return;
  state.outputChars += text.length;
  sink.enqueue({ delta: text });
}

function emitReasoning(
  state: StreamState,
  sink: ChunkSink,
  text: string,
): void {
  if (!text) return;
  state.outputChars += text.length;
  sink.enqueue({ reasoning: text });
}

function emitToolArgs(
  state: StreamState,
  sink: ChunkSink,
  toolCallId: string,
  args: string,
): void {
  if (!args) return;
  state.outputChars += args.length;
  state.emittedToolArgs.set(
    toolCallId,
    (state.emittedToolArgs.get(toolCallId) ?? "") + args,
  );
  sink.enqueue({ toolCallDelta: { toolCallId, arguments: args } });
}

/** Emits buffered object-form tool arguments, skipping anything already sent. */
function flushBufferedToolArgs(state: StreamState, sink: ChunkSink): void {
  for (const [toolCallId, canonical] of state.bufferedObjectArgs) {
    if (canonical !== state.emittedToolArgs.get(toolCallId)) {
      emitToolArgs(state, sink, toolCallId, canonical);
    }
  }
  state.bufferedObjectArgs.clear();
}

/**
 * Throws for a failure frame. An `exception` frame names its type in
 * `:exception-type`, an `error` frame uses `:error-code` and `:error-message`.
 */
function throwOnFailureFrame({ headers, payload }: EventFrame): void {
  const messageType = headers[":message-type"];
  const code = headers[":exception-type"] || headers[":error-code"];
  if (messageType !== "exception" && messageType !== "error" && !code) return;

  const status = code?.includes("Throttl")
    ? 429
    : code?.includes("Validation")
      ? 400
      : code?.includes("ServiceUnavailable")
        ? 503
        : 502;
  const message =
    headers[":error-message"] ||
    payload?.message ||
    payload?.Message ||
    "stream failed";
  throw new ProviderError(
    "Kiro",
    status,
    `${code ?? "unknown error"}: ${message}`,
    null,
    0,
  );
}

function readStopReason(payload: EventFrame["payload"]): string {
  const nested = (payload?.metadataEvent ?? payload?.messageStopEvent) as
    | { stopReason?: unknown }
    | undefined;
  const reason = payload?.stopReason ?? nested?.stopReason;
  return typeof reason === "string" ? reason.toUpperCase() : "";
}

/** Processes one decoded frame. */
function handleFrame(
  state: StreamState,
  frame: EventFrame,
  sink: ChunkSink,
): void {
  throwOnFailureFrame(frame);

  const eventType = frame.headers[":event-type"] ?? "";
  const payload = frame.payload;

  // Reasoning frames
  if (eventType === "reasoningContentEvent") {
    emitReasoning(state, sink, extractReasoningText(payload));
    return;
  }

  // Assistant content with inline thinking
  if (eventType === "assistantResponseEvent") {
    splitInlineThinking(
      state.thinkingState,
      payload?.content as string | undefined,
      (s) => emitText(state, sink, s),
      (s) => emitReasoning(state, sink, s),
    );
    return;
  }

  // Code events carry plain content
  if (eventType === "codeEvent") {
    if (typeof payload?.content === "string") {
      emitText(state, sink, payload.content);
    }
    return;
  }

  // Tool use events
  if (eventType === "toolUseEvent" && payload) {
    const uses = Array.isArray(payload) ? payload : [payload];

    for (const use of uses as Array<Record<string, unknown>>) {
      const toolCallId =
        (use.toolUseId as string) ??
        `tc_${Date.now()}_${state.anonymousTools++}`;
      const wireName = (use.name as string) ?? "";
      const input = use.input;

      if (!state.startedTools.has(toolCallId)) {
        state.startedTools.add(toolCallId);
        state.outputChars += wireName.length;
        sink.enqueue({
          toolCallStart: {
            toolCallId,
            toolName: state.toolNames.get(wireName) ?? wireName,
          },
        });
      }

      if (typeof input === "string") {
        // Incremental JSON fragments.
        emitToolArgs(state, sink, toolCallId, input);
      } else if (input !== null && typeof input === "object") {
        // A partial object that grows: only the last one is complete.
        state.bufferedObjectArgs.set(toolCallId, JSON.stringify(input));
      }

      if (use.stop === true) flushBufferedToolArgs(state, sink);
    }
    return;
  }

  if (eventType === "contextUsageEvent") {
    const pct = Number(payload?.contextUsagePercentage);
    if (Number.isFinite(pct)) state.contextUsagePercentage = pct;
    return;
  }

  // Kiro meters credits (`usage` + `unit`), not tokens — never read this as
  // a token count (see usage.ts).
  if (eventType === "meteringEvent") {
    const metering = parseKiroMetering(payload);
    if (metering && KIRO_DEBUG) {
      console.log("[kiro] meteringEvent", JSON.stringify(metering));
    }
    state.meteringSeen = true;
  }

  state.usage = parseKiroTokenUsage(eventType, payload) ?? state.usage;

  // Terminal frames — these end the turn. metadataEvent is the reliable marker
  // (always present in trailers).
  if (
    eventType === "metadataEvent" ||
    eventType === "meteringEvent" ||
    eventType === "messageStopEvent" ||
    eventType === "done" ||
    payload?.messageStopEvent !== undefined
  ) {
    flushBufferedToolArgs(state, sink);
    state.stopSeen = true;
    state.stopReason = readStopReason(payload) || state.stopReason;
  }
}

/** Handles every complete frame currently buffered in the queue. */
function drainQueue(state: StreamState, sink: ChunkSink): void {
  while (true) {
    const totalLength = state.queue.peekUint32BE(0);
    if (totalLength === null) return;
    if (totalLength < MIN_FRAME_LENGTH || totalLength > MAX_FRAME_LENGTH) {
      throw new ProviderError(
        "Kiro",
        502,
        "invalid EventStream frame length",
        null,
        0,
      );
    }

    const frameData = state.queue.read(totalLength);
    if (!frameData) return;

    const frame = parseEventFrame(frameData);
    if (KIRO_DEBUG) {
      console.log("[kiro] frame", JSON.stringify(frame?.headers ?? "invalid"));
    }
    if (frame) handleFrame(state, frame, sink);
  }
}

function finishReason(state: StreamState): CanonicalFinishReason {
  switch (state.stopReason) {
    case "MAX_TOKENS":
    case "MODEL_CONTEXT_WINDOW_EXCEEDED":
      return "length";
    case "CONTENT_FILTERED":
    case "GUARDRAIL_INTERVENED":
      return "content_filter";
    default:
      return state.startedTools.size > 0 ? "tool_call" : "stop";
  }
}

/** Emits trailing thinking text, buffered tool args, and the finish chunk. */
function finish(
  state: StreamState,
  sink: ChunkSink,
  contextWindow: number,
): void {
  if (state.stopReason.startsWith("MALFORMED")) {
    throw new ProviderError(
      "Kiro",
      502,
      `stopped with ${state.stopReason}`,
      null,
      0,
    );
  }

  flushPendingThinking(
    state.thinkingState,
    (s) => emitText(state, sink, s),
    (s) => emitReasoning(state, sink, s),
  );
  flushBufferedToolArgs(state, sink);

  if (
    !state.stopSeen &&
    state.outputChars === 0 &&
    state.startedTools.size === 0
  ) {
    throw new ProviderError("Kiro", 502, "stream ended early", null, 0);
  }

  sink.enqueue({
    delta: "",
    finishReason: finishReason(state),
    usage:
      state.usage ??
      estimateKiroUsage(
        state.contextUsagePercentage,
        state.outputChars,
        contextWindow,
      ),
  });
}

/** Creates a ReadableStream that parses Kiro's binary EventStream frames. */
export function createKiroStream(
  res: Response,
  { contextWindow = 200_000, toolNames = new Map() }: KiroStreamOptions = {},
): ReadableStream<CanonicalStreamChunk> {
  const reader = res.body?.getReader();
  let closed = false;
  let failure: { error: unknown } | null = null;
  let trailerDeadline: Promise<typeof EOF> | undefined;

  const state: StreamState = {
    queue: new ByteQueue(),
    thinkingState: { thinkingMode: false, pendingTag: "" },
    toolNames,
    usage: null,
    contextUsagePercentage: 0,
    outputChars: 0,
    stopSeen: false,
    meteringSeen: false,
    stopReason: "",
    startedTools: new Set(),
    anonymousTools: 0,
    bufferedObjectArgs: new Map(),
    emittedToolArgs: new Map(),
  };

  if (KIRO_DEBUG) {
    console.log("[kiro] stream opened", res.status);
  }

  /** The turn is over and nothing worth waiting for is missing. */
  const isComplete = () =>
    state.stopSeen &&
    (state.meteringSeen ||
      state.usage !== null ||
      state.contextUsagePercentage > 0);

  const read = async () => {
    if (!reader) return EOF;
    if (!state.stopSeen) return reader.read();
    // The answer is complete and the socket may stay open forever: give the
    // usage frame a moment, and do not fail the turn if the socket breaks.
    trailerDeadline ??= Bun.sleep(TRAILER_WAIT_MS).then(() => EOF);
    return Promise.race([reader.read().catch(() => EOF), trailerDeadline]);
  };

  return new ReadableStream<CanonicalStreamChunk>({
    async pull(controller) {
      if (failure) throw failure.error;

      let emitted = false;
      const sink: ChunkSink = {
        enqueue(chunk) {
          emitted = true;
          controller.enqueue(chunk);
        },
      };

      try {
        // The runtime does not call pull() again after a pull that enqueued
        // nothing, so keep reading until there is output or the stream ends.
        while (!closed && !emitted) {
          const { done, value } = await read();
          if (closed) return; // cancelled meanwhile
          if (value) state.queue.push(value);

          if (KIRO_DEBUG) {
            console.log(
              `[kiro] read done=${done} bytes=${value?.length ?? 0} queued=${state.queue.length}`,
            );
          }

          drainQueue(state, sink);

          if (done || isComplete()) {
            if (KIRO_DEBUG) {
              console.log(
                `[kiro] finishing on ${done ? "EOF or trailer timeout" : "stop signal"}, leftover=${state.queue.length}`,
              );
            }
            finish(state, sink, contextWindow);
            closed = true;
            controller.close();
            reader?.cancel().catch(() => {});
          }
        }
      } catch (error) {
        reader?.cancel().catch(() => {});
        // Erroring a stream discards its queue: deliver what came first, and
        // fail on the next pull.
        if (!emitted) throw error;
        failure = { error };
      }
    },

    cancel(reason) {
      closed = true;
      reader?.cancel(reason).catch(() => {});
    },
  });
}
