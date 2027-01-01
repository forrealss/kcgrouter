/**
 * Qoder adapter for kcgrouter — sends chat requests to Qoder's COSY-signed
 * inference endpoint at api3.qoder.sh (or api2 for job-token traffic), then
 * unwraps Qoder's `{statusCodeValue, body}` SSE envelope into canonical
 * stream chunks.
 *
 * Ported from 9router's executors/qoder.js:
 *   - URL is api3.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation
 *     with `&Encode=1` so the body can ship through the WAF-bypass encoder.
 *   - Authentication is COSY (RSA + AES + MD5 + Cosy-* headers), not a
 *     static HMAC.
 *   - The request shape Qoder expects is non-trivial (chat_context with
 *     mirrored modelConfig, business block with stable IDs, system text
 *     hoisted out of the messages array).
 *   - The per-model `model_config` block is fetched live from
 *     /algo/api/v2/model/list and cached; sending the wrong block silently
 *     downgrades to a different model upstream.
 *   - Failures arrive inside an HTTP 200 stream, see errors.ts.
 */

import {
  carryRetryMeta,
  fetchWithRetry,
  ProviderError,
  readRetryMeta,
} from "../retry";
import type {
  AdapterRequestOptions,
  CanonicalContentPart,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../types";
import {
  QODER_CHAT_BASE_ALT,
  QODER_CHAT_SIG_PATH,
  QODER_CHAT_URL_ENCODED,
} from "./constants";
import { buildCosyHeaders } from "./cosy";
import { qoderEncodeBody } from "./encoding";
import { QoderError, qoderError } from "./errors";
import { resolveQoderImages } from "./images";
import {
  getQoderModelConfig,
  invalidateQoderJobToken,
  isQoderJobToken,
  isQoderPat,
  type ResolvedQoderCredential,
  resolveQoderCredentials,
} from "./model-catalog";
import { buildQoderRequestBody } from "./payload";

const CHAT_TIMEOUT_MS = 120_000;

/** Total time one request may wait for a queued model. */
const MAX_QUEUE_WAIT_MS = 60_000;

function buildChatUrl(accessToken: string): string {
  // Job-token (jt-...) traffic must hit api2.qoder.sh — api3 rejects jt-
  // with "Login expired" (403). PAT/device traffic stays on api3.
  if (isQoderJobToken(accessToken)) {
    return `${QODER_CHAT_BASE_ALT}/algo${QODER_CHAT_SIG_PATH}?FetchKeys=llm_model_result&AgentId=agent_common&Encode=1`;
  }
  return QODER_CHAT_URL_ENCODED;
}

/**
 * Open a chat stream. Rejects with a `ProviderError` when Qoder refuses the
 * request, also when it does so inside the stream before any output.
 */
async function openQoderChat(
  req: CanonicalRequest,
  apiKey: string,
  model: string,
  opts?: AdapterRequestOptions,
): Promise<ReadableStream<CanonicalStreamChunk>> {
  const creds = await resolveQoderCredentials(apiKey);
  try {
    return await sendQoderChat(req, apiKey, creds, model, opts);
  } catch (err) {
    const jobTokenRejected =
      err instanceof QoderError && err.status === 401 && isQoderPat(apiKey);
    if (!jobTokenRejected) throw err;
    // The job token died before its expiry; the PAT itself may be fine.
    invalidateQoderJobToken(apiKey);
    const renewed = await resolveQoderCredentials(apiKey);
    return sendQoderChat(req, apiKey, renewed, model, opts);
  }
}

/** Resolve the model config, build + encode + sign the payload and POST it. */
async function sendQoderChat(
  req: CanonicalRequest,
  apiKey: string,
  creds: ResolvedQoderCredential,
  model: string,
  opts?: AdapterRequestOptions,
): Promise<ReadableStream<CanonicalStreamChunk>> {
  const qoderKey = String(model || "").replace(/^qoder\//, "");
  const modelConfig = await getQoderModelConfig(apiKey, qoderKey);

  const { payload } = buildQoderRequestBody(
    await resolveQoderImages(req, creds, modelConfig),
    model,
    modelConfig,
    creds.userId,
  );

  const plainBody = Buffer.from(JSON.stringify(payload), "utf8");
  const body = Buffer.from(qoderEncodeBody(plainBody), "latin1");
  const url = buildChatUrl(creds.accessToken);
  const modelSource =
    typeof modelConfig.source === "string" ? modelConfig.source : "system";

  const init = {
    method: "POST",
    body,
    // A getter, because fetchWithRetry reads it again for every attempt: Qoder
    // rejects a signature it has seen before as a duplicate request.
    get headers(): Record<string, string> {
      return {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
        "Cache-Control": "no-cache",
        "X-Model-Key": qoderKey,
        "X-Model-Source": modelSource,
        // gzip triggers signature validation on Qoder's CDN; force identity.
        "Accept-Encoding": "identity",
        ...buildCosyHeaders(body, url, {
          ...creds,
          authToken: creds.accessToken,
        }),
      };
    },
  };

  let waitedMs = 0;
  for (;;) {
    const response = await fetchWithRetry(url, init, {
      providerName: "Qoder",
      timeoutMs: CHAT_TIMEOUT_MS,
      retry: opts?.retry,
    });
    try {
      if (!response.ok) {
        const text = await response.text().catch(() => "");
        throw qoderError(response.status, text, readRetryMeta(response));
      }
      if (!response.body) throw qoderError(502, "empty response");
      return carryRetryMeta(await createQoderStream(response.body), response);
    } catch (err) {
      const delayMs = err instanceof QoderError ? err.queueDelayMs : null;
      if (delayMs === null) throw err;
      if (waitedMs + delayMs > MAX_QUEUE_WAIT_MS) {
        throw new QoderError(
          503,
          `model "${qoderKey}" is queued, retry shortly`,
          null,
          0,
          delayMs,
        );
      }
      // The queue is keyed on the request ids, so replay the same payload.
      waitedMs += delayMs;
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
}

// --- SSE envelope → canonical chunks ---

const FINISH_MAP: Record<string, CanonicalStreamChunk["finishReason"]> = {
  stop: "stop",
  length: "length",
  tool_calls: "tool_call",
  content_filter: "content_filter",
};

interface QoderDelta {
  content?: unknown;
  reasoning_content?: unknown;
  tool_calls?: Array<{
    index?: number;
    id?: string;
    function?: { name?: string; arguments?: string };
  }>;
  finish_reason?: string | null;
}

/** An OpenAI chunk, except that `finish_reason` can sit in three places. */
interface QoderInnerChunk {
  choices?: Array<{ delta?: QoderDelta; finish_reason?: string | null }>;
  finish_reason?: string | null;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    input_tokens?: number;
    output_tokens?: number;
  } | null;
}

function* deltaChunks(
  delta: QoderDelta | undefined,
  idByIndex: Map<number, string>,
): Generator<CanonicalStreamChunk> {
  if (typeof delta?.content === "string" && delta.content) {
    yield { delta: delta.content };
  }
  if (typeof delta?.reasoning_content === "string" && delta.reasoning_content) {
    yield { reasoning: delta.reasoning_content };
  }
  if (!Array.isArray(delta?.tool_calls)) return;
  for (const tc of delta.tool_calls) {
    const idx = tc.index ?? 0;
    if (tc.id && tc.function?.name && !idByIndex.has(idx)) {
      idByIndex.set(idx, tc.id);
      yield {
        toolCallStart: { toolCallId: tc.id, toolName: tc.function.name },
      };
    }
    const toolCallId = tc.id || idByIndex.get(idx);
    if (toolCallId && tc.function?.arguments) {
      yield {
        toolCallDelta: { toolCallId, arguments: tc.function.arguments },
      };
    }
  }
}

/** The payload of every `data:` line, including an unterminated last one. */
async function* readSseData(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const { done, value } = await reader.read();
    buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
    const lines = buffer.split("\n");
    buffer = done ? "" : (lines.pop() ?? "");
    for (const line of lines) {
      const trimmed = line.trim();
      if (trimmed.startsWith("data:")) yield trimmed.slice(5).trimStart();
    }
    if (done) return;
  }
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

/**
 * The body of a `{statusCodeValue, body}` envelope: an OpenAI chunk as JSON, or
 * "[DONE]". Throws when the envelope reports an error.
 */
function unwrapEnvelope(data: string): string {
  if (data === "[DONE]") return data;
  const envelope = parseJson(data) as {
    statusCodeValue?: unknown;
    body?: unknown;
  } | null;
  const body = envelope?.body ?? "";
  const inner = typeof body === "string" ? body : JSON.stringify(body);
  const status = Number(envelope?.statusCodeValue ?? 200);
  if (status !== 200 && !Number.isNaN(status)) {
    throw qoderError(status, inner || `upstream status ${status}`);
  }
  return inner;
}

/**
 * Unwrap Qoder's SSE into canonical chunks. Throws on an error envelope and
 * when the stream ends before the answer does.
 *
 * Critical: Qoder's SSE often keeps the socket open after the terminal frame
 * (agent keepalive), so stop at [DONE], or once both the finish reason and the
 * usage (which comes in a later frame) are known.
 */
async function* readQoderChunks(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): AsyncGenerator<CanonicalStreamChunk> {
  const idByIndex = new Map<number, string>();
  let finished = false;
  let usageSeen = false;

  try {
    for await (const data of readSseData(reader)) {
      const inner = unwrapEnvelope(data);
      if (inner === "[DONE]") return;
      const parsed = parseJson(inner) as QoderInnerChunk | null;
      if (!parsed) continue;

      const choice = parsed.choices?.[0];
      const reason =
        choice?.finish_reason ||
        choice?.delta?.finish_reason ||
        parsed.finish_reason;
      if (reason === "error_finish") {
        throw qoderError(502, String(choice?.delta?.content ?? ""));
      }

      yield* deltaChunks(choice?.delta, idByIndex);

      const u = parsed.usage;
      const usage = u && {
        inputTokens: u.prompt_tokens ?? u.input_tokens ?? 0,
        outputTokens: u.completion_tokens ?? u.output_tokens ?? 0,
      };
      const finishReason: CanonicalStreamChunk["finishReason"] =
        reason && !finished ? (FINISH_MAP[reason] ?? "stop") : undefined;
      if (usage || finishReason) {
        yield {
          delta: "",
          ...(finishReason && { finishReason }),
          ...(usage && { usage }),
        };
      }
      finished ||= finishReason !== undefined;
      usageSeen ||= !!usage;
      if (finished && usageSeen) return;
    }
  } catch (err) {
    // The answer is complete; a connection lost now only costs the usage.
    if (finished) return;
    throw err;
  } finally {
    reader.cancel().catch(() => {});
  }

  if (!finished) {
    throw new ProviderError(
      "Qoder",
      502,
      "the stream ended before the answer was complete",
      null,
      0,
    );
  }
}

/**
 * Canonical chunk stream over a Qoder response body. Waits for the first chunk,
 * so that an error reported before any output rejects instead of breaking a
 * stream that was already handed out.
 */
async function createQoderStream(
  body: ReadableStream<Uint8Array>,
): Promise<ReadableStream<CanonicalStreamChunk>> {
  const reader = body.getReader();
  const chunks = readQoderChunks(reader);
  let first: IteratorResult<CanonicalStreamChunk> | null = await chunks.next();

  return new ReadableStream<CanonicalStreamChunk>({
    async pull(controller) {
      const next = first ?? (await chunks.next());
      first = null;
      if (next.done) controller.close();
      else controller.enqueue(next.value);
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

// --- Canonical response assembly (non-streaming) ---

function assembleResponse(chunks: CanonicalStreamChunk[]): CanonicalResponse {
  let content = "";
  let reasoning = "";
  let finishReason: CanonicalResponse["finishReason"] = "stop";
  const usage = { inputTokens: 0, outputTokens: 0 };
  const toolCalls = new Map<
    string,
    { id: string; name: string; arguments: string }
  >();

  for (const chunk of chunks) {
    if (chunk.delta) content += chunk.delta;
    if (chunk.reasoning) reasoning += chunk.reasoning;
    if (chunk.usage) {
      usage.inputTokens = chunk.usage.inputTokens;
      usage.outputTokens = chunk.usage.outputTokens;
    }
    if (chunk.finishReason) finishReason = chunk.finishReason;
    if (chunk.toolCallStart) {
      toolCalls.set(chunk.toolCallStart.toolCallId, {
        id: chunk.toolCallStart.toolCallId,
        name: chunk.toolCallStart.toolName,
        arguments: "",
      });
    }
    if (chunk.toolCallDelta) {
      const existing = toolCalls.get(chunk.toolCallDelta.toolCallId);
      if (existing) {
        existing.arguments += chunk.toolCallDelta.arguments;
      }
    }
  }

  const parts: CanonicalContentPart[] = [];
  if (reasoning) parts.push({ type: "reasoning", text: reasoning });
  if (content) parts.push({ type: "text", text: content });
  for (const tc of toolCalls.values()) {
    parts.push({
      type: "tool_call",
      id: tc.id,
      name: tc.name,
      arguments: parseToolArguments(tc.arguments),
    });
  }

  return {
    message: { role: "assistant", content: parts },
    usage,
    finishReason,
  };
}

function parseToolArguments(args: string): unknown {
  if (!args) return {};
  try {
    return JSON.parse(args);
  } catch {
    return args;
  }
}

// Internal helpers exposed for unit tests (not part of the adapter API).
export { assembleResponse, createQoderStream };

export const qoderAdapter: ProviderAdapter = {
  transport: "qoder",

  async send(
    req,
    credential,
    model,
    _baseUrl,
    opts,
  ): Promise<CanonicalResponse> {
    // Qoder always streams (payload.stream=true); consume the unwrapped
    // stream fully to assemble the non-streaming response.
    const stream = await openQoderChat(req, credential.apiKey, model, opts);
    const chunks = await Bun.readableStreamToArray(stream);
    return carryRetryMeta(assembleResponse(chunks), stream);
  },

  async sendStream(
    req,
    credential,
    model,
    _baseUrl,
    opts,
  ): Promise<ReadableStream<CanonicalStreamChunk>> {
    return openQoderChat(req, credential.apiKey, model, opts);
  },
};
