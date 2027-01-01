import {
  createGeminiContext,
  createGeminiStream,
  type GeminiContext,
  type GeminiResponse,
  parseGeminiResponse,
} from "../gemini/shared";
import { fetchJson } from "../helpers";
import {
  carryRetryMeta,
  fetchWithRetry,
  LONG_REQUEST_TIMEOUT_MS,
  ProviderError,
  providerError,
} from "../retry";
import type {
  AdapterCredential,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../types";
import { ANTIGRAVITY_USER_AGENT, antigravityConfig } from "./config";
import { resolveWireModel } from "./models";
import type { AntigravityCredential } from "./oauth";
import { buildAntigravityPayload } from "./payload";

const PROVIDER_NAME = "Antigravity";

function buildUrl(baseUrl: string | undefined, stream: boolean): string {
  const base = (baseUrl ?? antigravityConfig.baseUrl).replace(/\/+$/, "");
  const action = stream
    ? "v1internal:streamGenerateContent?alt=sse"
    : "v1internal:generateContent";
  return `${base}/${action}`;
}

function buildHeaders(accessToken: string): Record<string, string> {
  return {
    "Content-Type": "application/json",
    Authorization: `Bearer ${accessToken}`,
    "User-Agent": ANTIGRAVITY_USER_AGENT,
  };
}

function buildRequest(
  req: CanonicalRequest,
  credential: AdapterCredential,
  model: string,
): { ctx: GeminiContext; body: Record<string, unknown> } {
  const { projectId } = credential as AntigravityCredential;
  if (!projectId) {
    // Google answers a project the account does not own with a bare 429, so
    // never invent one. "auth": only this account is affected.
    throw new ProviderError(
      PROVIDER_NAME,
      422,
      "Missing Google projectId: sign in to Antigravity once with this account, then reconnect it",
      null,
      0,
      "auth",
    );
  }
  const ctx = createGeminiContext(
    PROVIDER_NAME,
    req,
    credential,
    resolveWireModel(model),
  );
  return { ctx, body: buildAntigravityPayload(req, model, ctx, projectId) };
}

/**
 * Cloud Code wraps the Gemini response in a `response` field, but tolerate a
 * bare Gemini body too — the two shapes differ between API versions.
 */
function unwrap(
  data: GeminiResponse & { response?: GeminiResponse },
): GeminiResponse {
  return data.response ?? data;
}

export const antigravityAdapter: ProviderAdapter = {
  transport: "antigravity",

  async send(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<CanonicalResponse> {
    const { ctx, body } = buildRequest(req, credential, model);
    const data = (await fetchJson(
      buildUrl(baseUrl, false),
      buildHeaders(credential.apiKey),
      body,
      PROVIDER_NAME,
      { ...opts, timeoutMs: LONG_REQUEST_TIMEOUT_MS },
    )) as GeminiResponse;
    return carryRetryMeta(parseGeminiResponse(unwrap(data), ctx), data);
  },

  async sendStream(
    req,
    credential,
    model,
    baseUrl,
    opts,
  ): Promise<ReadableStream<CanonicalStreamChunk>> {
    const { ctx, body } = buildRequest(req, credential, model);
    const res = await fetchWithRetry(
      buildUrl(baseUrl, true),
      {
        method: "POST",
        headers: buildHeaders(credential.apiKey),
        body: JSON.stringify(body),
      },
      { providerName: PROVIDER_NAME, retry: opts?.retry },
    );

    if (!res.ok) {
      throw providerError(PROVIDER_NAME, res, await res.text());
    }
    return carryRetryMeta(createGeminiStream(res, ctx, unwrap), res);
  },
};
