import type { ProviderTransport } from "../../db/schema";
import { ANTIGRAVITY_USER_AGENT } from "../providers/antigravity/config";
import { RETRIEVE_USER_QUOTA_SUMMARY_URL } from "../providers/antigravity/quota";
import {
  invalidateQoderJobToken,
  resolveQoderCredentials,
  resolveQoderModels,
} from "../providers/qoder/model-catalog";
import { getAdapter } from "../providers/registry";
import {
  classifyError,
  type ErrorKind,
  errorStatus,
  providerError,
} from "../providers/retry";
import type { AdapterCredential, CanonicalRequest } from "../providers/types";
import { ensureFreshAccessToken } from "./antigravity-oauth.service";
import * as ModelRegistry from "./model-registry.service";
import * as ProviderRegistry from "./provider-registry.service";

export interface TestConnectionResult {
  status: "ok" | "error";
  latencyMs: number;
  error?: string;
  /** What the failure says about the account (see classifyError). */
  errorKind?: ErrorKind;
}

export type TestModelResult = TestConnectionResult;

function failure(start: number, err: unknown): TestConnectionResult {
  return {
    status: "error",
    latencyMs: Date.now() - start,
    error: err instanceof Error ? err.message : "Unknown error",
    errorKind: classifyError(err),
  };
}

function invalidKey(start: number): TestConnectionResult {
  return {
    status: "error",
    latencyMs: Date.now() - start,
    error: "Invalid API key",
    errorKind: "auth",
  };
}

const CONNECTION_PROBE: CanonicalRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "test" }] }],
  maxTokens: 1,
  stream: false,
};

// Probe tuning, verified against api.commandcode.ai with a reasoning model:
//   "test" @ 16  -> finishReason "length", 0 visible chars, 67 reasoning chars
//   "test" @ 512 -> finishReason "stop",   "Ready. What do you need?"
//   this prompt @ 256 -> finishReason "stop", "OK"
// A directive prompt keeps thinking short; the ceiling covers thinking plus a
// brief answer without making the probe expensive.
const PROBE_PROMPT = "Reply with exactly one word: OK";
const PROBE_MAX_TOKENS = 256;

/** Cheap current model per transport, for providers without a usable row. */
const DEFAULT_TEST_MODELS: Record<ProviderTransport, string> = {
  openai: "gpt-6-luna",
  anthropic: "claude-haiku-5-5",
  gemini: "gemini-3.5-flash-lite",
  kiro: "claude-haiku-4.5",
  "command-code": "deepseek/deepseek-v4-flash",
  mimo: "mimo-v2.6-flash",
  qoder: "efficient",
  antigravity: "gemini-4-hydrogen-low",
};

function resolveTestModelId(provider: ProviderRegistry.Provider): string {
  const enabled = ModelRegistry.listEnabledModels(provider.id)[0];
  if (enabled) return enabled.modelId;

  // A custom host may only know its own ids, so a disabled row beats the
  // default. Builtin providers always have seeded rows, in no useful order.
  const registered = provider.isBuiltin
    ? undefined
    : ModelRegistry.listModels(provider.id)[0];
  return registered?.modelId ?? DEFAULT_TEST_MODELS[provider.transport];
}

async function testOpenAIModelsEndpoint(
  baseUrl: string,
  apiKey: string,
): Promise<{ ok: boolean; status: number }> {
  const url = `${baseUrl.replace(/\/+$/, "")}/models`;
  const res = await fetch(url, {
    method: "GET",
    headers: { Authorization: `Bearer ${apiKey}` },
  });
  return { ok: res.ok, status: res.status };
}

/** Test with a minimal completion through the provider's own adapter. */
async function testCompletion(
  provider: ProviderRegistry.Provider,
  credential: AdapterCredential,
): Promise<TestConnectionResult> {
  const start = Date.now();
  try {
    await getAdapter(provider.transport).send(
      CONNECTION_PROBE,
      credential,
      resolveTestModelId(provider),
      provider.baseUrl,
    );
    return { status: "ok", latencyMs: Date.now() - start };
  } catch (err) {
    return failure(start, err);
  }
}

async function testOpenAIConnection(
  provider: ProviderRegistry.Provider,
  credential: AdapterCredential,
): Promise<TestConnectionResult> {
  const start = Date.now();

  // 1. Try GET /models first (cheapest, no model dependency)
  const modelsResult = await testOpenAIModelsEndpoint(
    provider.baseUrl,
    credential.apiKey,
  );

  if (modelsResult.ok) {
    return { status: "ok", latencyMs: Date.now() - start };
  }

  // 401/403 = definitely bad key
  if (modelsResult.status === 401 || modelsResult.status === 403) {
    return invalidKey(start);
  }

  // 2. /models unavailable — fallback to a minimal chat completion
  return testCompletion(provider, credential);
}

export async function testConnection(
  accountId: string,
): Promise<TestConnectionResult> {
  const account = ProviderRegistry.getAccount(accountId);
  if (!account) {
    return { status: "error", latencyMs: 0, error: "Account not found" };
  }

  const provider = ProviderRegistry.getProvider(account.providerId);
  if (!provider) {
    return { status: "error", latencyMs: 0, error: "Provider not found" };
  }

  let credential: AdapterCredential;
  try {
    credential = ProviderRegistry.getDecryptedCredential(accountId);
  } catch (err) {
    // Decryption can fail when the ENCRYPTION_KEY used at creation time
    // differs from the one in effect now (e.g. dev vs production secrets).
    // Surface that as a normal error result instead of crashing the request.
    const detail = err instanceof Error ? err.message : "Unknown error";
    return {
      status: "error",
      latencyMs: 0,
      error: `Failed to decrypt API key (the ENCRYPTION_KEY may differ from when this account was created): ${detail}`,
    };
  }

  switch (provider.transport) {
    case "command-code":
      return testCommandCodeConnection(credential, provider.baseUrl);
    case "antigravity":
      return testAntigravityConnection(account.id, credential.apiKey);
    case "qoder":
      return testQoderConnection(credential.apiKey);
    // OpenAI-compatible: GET /models first, fallback to chat completion
    case "openai":
    case "mimo":
      return testOpenAIConnection(provider, credential);
    default:
      return testCompletion(provider, credential);
  }
}

/**
 * Qoder: the token exchange proves the PAT and the model list proves the
 * request signature, neither of which costs credits.
 */
async function testQoderConnection(
  apiKey: string,
): Promise<TestConnectionResult> {
  const start = Date.now();
  try {
    // A cached job token would hide a revoked PAT.
    invalidateQoderJobToken(apiKey);
    await resolveQoderCredentials(apiKey);
    if (!(await resolveQoderModels(apiKey, { forceRefresh: true }))) {
      throw new Error(
        "Qoder accepted the token but the model list was refused",
      );
    }
    return { status: "ok", latencyMs: Date.now() - start };
  } catch (err) {
    return failure(start, err);
  }
}

/**
 * Antigravity connection test: probe the Cloud Code quota endpoint with the
 * stored access token, which costs no quota. A 2xx means the token and endpoint
 * are usable; a 401 means the token is stale and could not be refreshed.
 *
 * The body must carry the account's Cloud Code `project` (resolved at login
 * and stored in the OAuth blob). Google answers an empty-body probe with a
 * misleading 403 SUBSCRIPTION_REQUIRED (#3501) — the same token succeeds
 * once the project is included, and chat requests always carry it, so the
 * empty body made healthy accounts look revoked.
 */
async function testAntigravityConnection(
  accountId: string,
  apiKey: string,
): Promise<TestConnectionResult> {
  const start = Date.now();
  try {
    // Refresh first so a stale token doesn't fail the probe. Also picks up
    // the stored projectId for the request body.
    const fresh = await ensureFreshAccessToken(accountId);
    const token = fresh?.apiKey ?? apiKey;
    const projectId = fresh?.projectId;

    const res = await fetch(RETRIEVE_USER_QUOTA_SUMMARY_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${token}`,
        "User-Agent": ANTIGRAVITY_USER_AGENT,
      },
      body: JSON.stringify(projectId ? { project: projectId } : {}),
    });

    if (res.status === 401 || res.status === 403) {
      const text = await res.text();
      const licenseRevoked = text.includes("SUBSCRIPTION_REQUIRED");
      return {
        status: "error",
        latencyMs: Date.now() - start,
        error: licenseRevoked
          ? "Google reports the account has no Antigravity license (SUBSCRIPTION_REQUIRED) — the OAuth login itself is fine"
          : "Access token rejected — re-run the OAuth login",
        errorKind: "auth",
      };
    }
    if (!res.ok) {
      const text = await res.text();
      throw providerError("Antigravity", res, text.slice(0, 200));
    }
    return { status: "ok", latencyMs: Date.now() - start };
  } catch (err) {
    return failure(start, err);
  }
}

async function testCommandCodeConnection(
  credential: AdapterCredential,
  baseUrl: string,
): Promise<TestConnectionResult> {
  const start = Date.now();
  try {
    await getAdapter("command-code").send(
      CONNECTION_PROBE,
      credential,
      DEFAULT_TEST_MODELS["command-code"],
      baseUrl,
    );
  } catch (err) {
    const status = errorStatus(err);
    if (status === 401) return invalidKey(start);
    // A rate limit still proves the key. Any other status is shown as is, so a
    // plan without API access is not reported as a bad key.
    if (status !== 429) return failure(start, err);
  }
  return { status: "ok", latencyMs: Date.now() - start };
}

export async function testModel(
  accountId: string,
  modelId: string,
): Promise<TestModelResult> {
  const account = ProviderRegistry.getAccount(accountId);
  if (!account) {
    return { status: "error", latencyMs: 0, error: "Account not found" };
  }

  const provider = ProviderRegistry.getProvider(account.providerId);
  if (!provider) {
    return { status: "error", latencyMs: 0, error: "Provider not found" };
  }

  let credential: AdapterCredential;
  try {
    credential = ProviderRegistry.getDecryptedCredential(accountId);
  } catch (err) {
    const detail = err instanceof Error ? err.message : "Unknown error";
    return {
      status: "error",
      latencyMs: 0,
      error: `Failed to decrypt API key (the ENCRYPTION_KEY may differ from when this account was created): ${detail}`,
    };
  }
  const adapter = getAdapter(provider.transport);

  const start = Date.now();
  try {
    // OAuth access tokens expire hourly, so refresh first like the router does.
    const fresh = (await ensureFreshAccessToken(accountId)) ?? credential;
    const res = await adapter.send(
      {
        messages: [
          {
            role: "user",
            // An explicit, trivially answerable instruction. A bare "test"
            // makes reasoning models deliberate about what is being asked,
            // burning the token budget before any visible text is emitted.
            content: [{ type: "text", text: PROBE_PROMPT }],
          },
        ],
        // Reasoning models spend this budget on internal thinking first, so a
        // small ceiling (1, or even 16) returns finishReason "length" with zero
        // visible tokens. Leave enough headroom for thinking plus a short
        // answer, while keeping the probe cheap.
        maxTokens: PROBE_MAX_TOKENS,
        stream: false,
      },
      fresh,
      modelId,
      provider.baseUrl,
    );

    // A 2xx alone isn't proof the model works — verify it actually produced
    // something usable.
    const produced = res.message.content.some(
      (part) =>
        (part.type === "text" && part.text.trim().length > 0) ||
        part.type === "tool_call",
    );
    if (!produced) {
      // finishReason "length" here means the budget was consumed before any
      // visible token, which is a probe-tuning problem rather than a dead
      // model. Say so, otherwise this reads as a provider failure.
      const hint =
        res.finishReason === "length"
          ? "Model produced no visible output before hitting the token limit (likely spent on reasoning)"
          : "Model returned an empty response";
      return {
        status: "error",
        latencyMs: Date.now() - start,
        error: hint,
        errorKind: "request",
      };
    }

    return { status: "ok", latencyMs: Date.now() - start };
  } catch (err) {
    return failure(start, err);
  }
}
