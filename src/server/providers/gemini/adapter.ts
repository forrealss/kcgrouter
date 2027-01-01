import { fetchJson } from "../helpers";
import {
  carryRetryMeta,
  fetchWithRetry,
  LONG_REQUEST_TIMEOUT_MS,
  providerError,
} from "../retry";
import type {
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../types";
import { geminiConfig } from "./config";
import { GEMINI_MAX_OUTPUT_TOKENS } from "./models";
import {
  buildGeminiRequest,
  buildGenerationConfig,
  createGeminiContext,
  createGeminiStream,
  functionCallingConfig,
  type GeminiContext,
  type GeminiResponse,
  isGemini3OrLater,
  parseGeminiResponse,
} from "./shared";

const PROVIDER_NAME = "Gemini";

function headers(apiKey: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    [geminiConfig.authHeader]: apiKey,
  };
}

/** Clamps the client's effort to the levels Gemini 3 and 4 share. */
function thinkingLevel(effort: string, model: string): string | null {
  switch (effort) {
    case "none":
    case "minimal":
    case "low":
      return "low";
    case "medium":
    case "high":
      return effort;
    case "xhigh":
    case "max":
      return /^gemini-4-(hydrogen|neon)/.test(model) ? "xhigh" : "high";
    default:
      return null;
  }
}

function buildBody(
  req: CanonicalRequest,
  ctx: GeminiContext,
): Record<string, unknown> {
  const body: Record<string, unknown> = buildGeminiRequest(req, ctx);

  const generationConfig = buildGenerationConfig(req, {
    maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
    // Deprecated since Gemini 3.5: ignored in range, a 400 out of range.
    sampling: !/^gemini-(3\.[5-9]|4|helium)/.test(ctx.model),
  });
  const level =
    req.reasoningEffort && isGemini3OrLater(ctx.model)
      ? thinkingLevel(req.reasoningEffort, ctx.model)
      : null;
  if (level) generationConfig.thinkingConfig = { thinkingLevel: level };
  if (Object.keys(generationConfig).length > 0) {
    body.generationConfig = generationConfig;
  }

  const callingConfig = functionCallingConfig(req, ctx);
  if (body.tools && callingConfig) {
    body.toolConfig = { functionCallingConfig: callingConfig };
  }
  return body;
}

function modelUrl(baseUrl: string | undefined, model: string): string {
  const base = (baseUrl ?? geminiConfig.baseUrl).replace(/\/+$/, "");
  return `${base}/v1beta/models/${model}`;
}

export const geminiAdapter: ProviderAdapter = {
  transport: "gemini",

  async send(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<CanonicalResponse> {
    const ctx = createGeminiContext(PROVIDER_NAME, req, credential, model);
    const data = (await fetchJson(
      `${modelUrl(baseUrl, model)}:generateContent`,
      headers(credential.apiKey),
      buildBody(req, ctx),
      PROVIDER_NAME,
      { ...opts, timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    )) as GeminiResponse;
    return carryRetryMeta(parseGeminiResponse(data, ctx), data);
  },

  async sendStream(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<ReadableStream<CanonicalStreamChunk>> {
    const ctx = createGeminiContext(PROVIDER_NAME, req, credential, model);
    const res = await fetchWithRetry(
      `${modelUrl(baseUrl, model)}:streamGenerateContent?alt=sse`,
      {
        method: "POST",
        headers: headers(credential.apiKey),
        body: JSON.stringify(buildBody(req, ctx)),
      },
      { providerName: PROVIDER_NAME, retry: opts?.retry },
    );

    if (!res.ok) {
      throw providerError(PROVIDER_NAME, res, await res.text());
    }
    return carryRetryMeta(createGeminiStream(res, ctx), res);
  },
};
