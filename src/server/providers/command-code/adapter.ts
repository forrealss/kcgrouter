import { anthropicAdapter } from "../anthropic/adapter";
import { buildOpenAIMessages, conversationId, fetchJson } from "../helpers";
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
  ProviderError,
  providerError,
} from "../retry";
import type {
  AdapterCredential,
  AdapterRequestOptions,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../types";
import { commandCodeConfig } from "./config";

const PROVIDER_NAME = "Command Code";

/** Ceiling the gateway enforces for every model. */
const MAX_TOKENS = 200_000;

/** Claude models are served on the Anthropic-format endpoint only. */
export function isClaudeModel(model: string): boolean {
  return /^claude-/i.test(model);
}

function providerApi(baseUrl: string = commandCodeConfig.baseUrl): string {
  return `${baseUrl.replace(/\/+$/, "")}/provider`;
}

/** Required by the gateway, which keys its prompt cache on it. */
function sessionHeader(
  req: CanonicalRequest,
  credential: AdapterCredential,
): Record<string, string> {
  return {
    "CommandCode-Session-Id": conversationId(req, credential.accountId),
  };
}

function headers(
  req: CanonicalRequest,
  credential: AdapterCredential,
): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${credential.apiKey}`,
    ...sessionHeader(req, credential),
  };
}

function buildBody(req: CanonicalRequest, model: string, stream: boolean) {
  const tools = buildChatTools(req);
  return {
    model,
    messages: buildOpenAIMessages(req, {
      // MiMo answers 400 when an assistant turn lacks its reasoning_content.
      reasoning: /(^|\/)mimo/i.test(model) ? "require" : "echo",
    }),
    max_tokens:
      req.maxTokens && req.maxTokens > 0
        ? Math.min(req.maxTokens, MAX_TOKENS)
        : undefined,
    temperature: req.temperature,
    stop: req.stop,
    tools,
    tool_choice: tools && chatToolChoice(req.toolChoice),
    stream,
    ...(stream ? { stream_options: { include_usage: true } } : {}),
  };
}

function anthropicOptions(
  req: CanonicalRequest,
  credential: AdapterCredential,
  opts: AdapterRequestOptions | undefined,
): AdapterRequestOptions {
  return {
    ...opts,
    headers: { ...opts?.headers, ...sessionHeader(req, credential) },
    // The gateway sends headers only once the model starts answering.
    timeoutMs: LONG_REQUEST_TIMEOUT_MS,
  };
}

/**
 * The gateway also answers 403 when it refuses a single prompt or model. Only
 * `upgrade_required` (plan without API access) is about the account.
 */
function toCommandCodeError(err: unknown): unknown {
  if (!(err instanceof ProviderError)) return err;
  const text = err.message.replace(/^\w[\w ]* API error \d+: /, "");
  const refused = err.status === 403 && !text.includes("upgrade_required");
  return new ProviderError(
    PROVIDER_NAME,
    err.status,
    text,
    err.retryAfterMs,
    err.retries,
    refused ? "request" : err.kind,
  );
}

const toError = (error: unknown) =>
  toCommandCodeError(inBandError(PROVIDER_NAME, error));

export const commandCodeAdapter: ProviderAdapter = {
  transport: "command-code",

  async send(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<CanonicalResponse> {
    const api = providerApi(baseUrl);
    try {
      if (isClaudeModel(model)) {
        return await anthropicAdapter.send(
          req,
          credential,
          model,
          api,
          anthropicOptions(req, credential, opts),
        );
      }

      const data = await fetchJson(
        `${api}/v1/chat/completions`,
        headers(req, credential),
        buildBody(req, model, false),
        PROVIDER_NAME,
        { ...opts, timeoutMs: LONG_REQUEST_TIMEOUT_MS },
      );
      return carryRetryMeta(parseChatResponse(data, toError), data);
    } catch (err) {
      throw toCommandCodeError(err);
    }
  },

  async sendStream(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<ReadableStream<CanonicalStreamChunk>> {
    const api = providerApi(baseUrl);
    try {
      if (isClaudeModel(model)) {
        return await anthropicAdapter.sendStream(
          req,
          credential,
          model,
          api,
          anthropicOptions(req, credential, opts),
        );
      }

      const res = await fetchWithRetry(
        `${api}/v1/chat/completions`,
        {
          method: "POST",
          headers: headers(req, credential),
          body: JSON.stringify(buildBody(req, model, true)),
        },
        {
          providerName: PROVIDER_NAME,
          retry: opts?.retry,
          // The gateway sends headers only once the model starts answering.
          timeoutMs: LONG_REQUEST_TIMEOUT_MS,
        },
      );
      if (!res.ok) throw providerError(PROVIDER_NAME, res, await res.text());
      if (!res.body) throw new Error("Command Code API returned no body");

      return carryRetryMeta(createChatStream(res, toError), res);
    } catch (err) {
      throw toCommandCodeError(err);
    }
  },
};
