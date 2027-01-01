import { buildOpenAIMessages, fetchJson } from "../helpers";
import {
  buildChatTools,
  chatToolChoice,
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

const toError = (error: unknown) => inBandError("OpenAI", error);

const DEFAULT_BASE_URL = "https://api.openai.com/v1";

function buildUrl(baseUrl: string): string {
  return `${baseUrl.replace(/\/+$/, "")}/chat/completions`;
}

function headers(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${apiKey}`,
  };
}

// --- Request body ---

/** api.openai.com and its regional hosts (eu.api.openai.com, ...). */
function isOfficialHost(url: string): boolean {
  return /(^|\.)api\.openai\.com$/i.test(new URL(url).hostname);
}

const REASONING_MODEL = /^(o\d|gpt-[56])/;

/** Chat Completions only runs tools on these with reasoning turned off. */
const TOOLS_NEED_NO_REASONING = /^gpt-(5\.[4-6]|6-(sol|luna))(-|$)/;

/** Models that accept `reasoning_effort: "none"`. */
const ACCEPTS_NONE = /^gpt-(5\.[1-6]|6-(sol|luna)|6\.1-terra)(-|$)/;

const DEFAULTS_TO_NONE = /^gpt-5\.[1-4](-|$)/;

/** Fits the client's effort to what the model takes on Chat Completions. */
function clampEffort(
  model: string,
  effort: string | undefined,
): string | undefined {
  switch (effort) {
    case "low":
    case "medium":
    case "high":
      return effort;
    case "xhigh":
    case "max": // Responses API only
      return /^(o\d|gpt-5(\.1)?(-|$))/.test(model) ? "high" : "xhigh";
    case "minimal":
      return /^gpt-5(-|$)/.test(model) ? effort : "low";
    case "none":
      return ACCEPTS_NONE.test(model) ? effort : "low";
    default:
      return undefined;
  }
}

/**
 * Sampling, limit and effort fields. OpenAI's current models reject a field or
 * combination they do not support, while other hosts on this transport may only
 * know the older names, so the model rules apply to OpenAI's own API only.
 */
function modelParams(
  req: CanonicalRequest,
  model: string,
  official: boolean,
): Record<string, unknown> {
  if (!official) {
    // reasoning_effort is left out: many compatible servers reject it, and
    // some clients attach an effort to every request.
    return {
      max_tokens: req.maxTokens,
      temperature: req.temperature,
      stop: req.stop,
    };
  }

  const limit = { max_completion_tokens: req.maxTokens };
  const sampling = { temperature: req.temperature };
  if (!REASONING_MODEL.test(model)) {
    return { ...limit, ...sampling, stop: req.stop };
  }

  const effort =
    req.tools?.length && TOOLS_NEED_NO_REASONING.test(model)
      ? "none"
      : clampEffort(model, req.reasoningEffort);
  const reasons = effort ? effort !== "none" : !DEFAULTS_TO_NONE.test(model);
  // Stop sequences are not supported by reasoning models.
  return {
    ...limit,
    ...(reasons ? {} : sampling),
    reasoning_effort: effort,
  };
}

function buildBody(
  req: CanonicalRequest,
  model: string,
  url: string,
  stream: boolean,
): Record<string, unknown> {
  const tools = buildChatTools(req);
  return {
    model,
    messages: buildOpenAIMessages(req),
    ...modelParams(req, model, isOfficialHost(url)),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
    tools,
    tool_choice: tools && chatToolChoice(req.toolChoice),
  };
}

export const openaiAdapter: ProviderAdapter = {
  transport: "openai",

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
      "OpenAI",
      { ...opts, timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    );
    // Carry retry metadata from the raw payload onto the parsed response.
    return carryRetryMeta(parseChatResponse(data, toError), data);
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
      { providerName: "OpenAI", retry: opts?.retry },
    );

    if (!res.ok) {
      const text = await res.text();
      throw providerError("OpenAI", res, text);
    }

    if (!res.body) {
      throw new Error(`OpenAI API returned no body`);
    }

    return carryRetryMeta(createChatStream(res, toError), res);
  },
};
