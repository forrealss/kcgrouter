import { buildOpenAIMessages, extractSystemText, fetchJson } from "../helpers";
import {
  buildChatTools,
  createChatStream,
  parseChatResponse,
} from "../openai-chat";
import {
  carryRetryMeta,
  fetchWithRetry,
  inBandError,
  LONG_REQUEST_TIMEOUT_MS,
  providerError,
} from "../retry";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../types";

const DEFAULT_BASE_URL = "https://api.xiaomimimo.com/v1";

// Documented ranges; anything outside them is a 400.
const MAX_COMPLETION_TOKENS = 131_072;
const MAX_TEMPERATURE = 1.5;

const toError = (error: unknown) => inBandError("MiMo", error);

function buildUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

function headers(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
}

/** MiMo rejects a system message anywhere but first: merge them into one. */
function withSystemFirst(req: CanonicalRequest): CanonicalRequest {
  if (!req.messages.some((m, i) => i > 0 && m.role === "system")) return req;
  return {
    ...req,
    messages: [
      {
        role: "system",
        content: [{ type: "text", text: extractSystemText(req) ?? "" }],
      },
      ...req.messages.filter((m) => m.role !== "system"),
    ],
  };
}

function buildBody(req: CanonicalRequest, model: string, stream: boolean) {
  return {
    model,
    // Thinking is on by default, and then every assistant turn in the history
    // must carry its reasoning_content.
    messages: buildOpenAIMessages(withSystemFirst(req), {
      reasoning: "require",
    }),
    max_completion_tokens:
      req.maxTokens && req.maxTokens > 0
        ? Math.min(req.maxTokens, MAX_COMPLETION_TOKENS)
        : undefined,
    temperature:
      req.temperature === undefined
        ? undefined
        : Math.min(req.temperature, MAX_TEMPERATURE),
    stop: req.stop,
    tools: buildChatTools(req),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

export const mimoAdapter: ProviderAdapter = {
  transport: "mimo",

  async send(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<CanonicalResponse> {
    const data = await fetchJson(
      buildUrl(baseUrl ?? DEFAULT_BASE_URL),
      headers(credential.apiKey),
      buildBody(req, model, false),
      "MiMo",
      { ...opts, timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
    return carryRetryMeta(parseChatResponse(data, toError), data);
  },

  async sendStream(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<ReadableStream<CanonicalStreamChunk>> {
    const res = await fetchWithRetry(
      buildUrl(baseUrl ?? DEFAULT_BASE_URL),
      {
        method: "POST",
        headers: headers(credential.apiKey),
        body: JSON.stringify(buildBody(req, model, true)),
      },
      {
        providerName: "MiMo",
        retry: opts?.retry,
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      },
    );

    if (!res.ok) throw providerError("MiMo", res, await res.text());
    if (!res.body) throw new Error("MiMo API returned no body");

    return carryRetryMeta(createChatStream(res, toError), res);
  },
};
