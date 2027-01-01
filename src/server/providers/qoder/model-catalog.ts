/**
 * Qoder credential resolution + model catalog fetcher, ported from 9router's
 * services/qoderModels.js and adapted to kcgrouter's flat `{ apiKey }`
 * credential model.
 *
 * A Qoder connection in kcgrouter stores a Personal Access Token (pt-...) as
 * its API key. PATs cannot sign COSY requests directly, so we exchange them
 * for short-lived job tokens (jt-...) via openapi.qoder.sh
 * /api/v1/jobToken/exchange (plain JSON POST), then resolve the userId via
 * the userinfo endpoint (needed for COSY signing).
 *
 * The live model catalog (/algo/api/v2/model/list, COSY-signed) provides the
 * exact per-model `model_config` block Qoder's chat endpoint requires —
 * sending the wrong block silently downgrades to a different model upstream.
 */

import { createHash } from "node:crypto";
import { ProviderError } from "../retry";
import {
  QODER_CHAT_BASE_ALT,
  QODER_CLIENT_TYPE,
  QODER_IDE_VERSION,
  QODER_JOB_TOKEN_EXCHANGE_URL,
  QODER_MODEL_LIST_URL,
  QODER_USERINFO_URL,
} from "./constants";
import { buildCosyHeaders, deriveMachineId } from "./cosy";
import { qoderModels } from "./models";

const FETCH_TIMEOUT_MS = 15_000;
const CACHE_TTL_MS = 60 * 60 * 1000; // 1h, same as the Kiro catalog
// Pause between catalog fetches that a failure or an unknown model asks for.
const CATALOG_RECHECK_MS = 5 * 60 * 1000;

const PAT_PREFIX = "pt-";
const JOB_TOKEN_PREFIX = "jt-";

// A job token lives 24h at most. It is cached per API key and exchanged again
// once it is within 5 minutes of expiry.
const JOB_TOKEN_REFRESH_BUFFER_MS = 5 * 60 * 1000;
const JOB_TOKEN_MAX_TTL_MS = 24 * 60 * 60 * 1000;

export interface ResolvedQoderCredential {
  accessToken: string;
  userId: string;
  machineId: string;
}

export interface QoderModelConfig {
  key: string;
  is_reasoning?: boolean;
  max_output_tokens?: number;
  [field: string]: unknown;
}

interface CatalogEntry {
  expiresAt: number;
  /** Last fetch attempt, successful or not. */
  checkedAt: number;
  models: Array<{
    id: string;
    name: string;
    contextLength: number;
    isVL: boolean;
    isReasoning: boolean;
    maxOutputTokens: number;
    description: string;
  }>;
  rawConfigs: Map<string, QoderModelConfig>;
}

interface JobTokenEntry {
  jobToken: string;
  /** Empty until userinfo has answered. */
  userId: string;
  expiresAt: number;
}

export function isQoderPat(token: string): boolean {
  return typeof token === "string" && token.startsWith(PAT_PREFIX);
}

export function isQoderJobToken(token: string): boolean {
  return typeof token === "string" && token.startsWith(JOB_TOKEN_PREFIX);
}

const jobTokenCache = new Map<string, JobTokenEntry>();
const pendingCredentials = new Map<string, Promise<ResolvedQoderCredential>>();

const catalogCache = new Map<string, CatalogEntry>();

/**
 * In-flight fetch promises keyed by cacheKey. Concurrent first-time callers
 * (parallel chat windows) all observe the same Promise so we fan-out exactly
 * one upstream request per credential per miss.
 */
const inflight = new Map<string, Promise<CatalogEntry | null>>();

function stableCacheKey(...parts: string[]): string {
  return createHash("sha256").update(parts.join("|")).digest("hex");
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Exchange a Qoder PAT (pt-...) for a short-lived job token (jt-...).
 * This endpoint is plain JSON POST — NOT COSY-signed.
 */
async function exchangeJobToken(pat: string): Promise<{
  jobToken: string;
  expiresAt: number;
}> {
  const res = await fetchWithTimeout(
    QODER_JOB_TOKEN_EXCHANGE_URL,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "User-Agent": "qodercli/1.0.0",
        "Cosy-Version": QODER_IDE_VERSION,
        "Cosy-ClientType": QODER_CLIENT_TYPE,
      },
      body: JSON.stringify({ personal_token: pat }),
    },
    FETCH_TIMEOUT_MS,
  );
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new ProviderError(
      "Qoder",
      res.status,
      `PAT exchange failed: ${text.slice(0, 200)}`,
      null,
      0,
      // The body holds nothing but the PAT, so any refusal is about the PAT.
      res.status < 500 && res.status !== 429 ? "auth" : undefined,
    );
  }
  const data = (await res.json().catch(() => ({}))) as {
    token?: string;
    expires_at?: string | number;
    expires_in?: number;
  };
  if (!data.token) {
    throw new ProviderError(
      "Qoder",
      502,
      "PAT exchange returned no job token",
      null,
      0,
    );
  }

  const maxExpiresAt = Date.now() + JOB_TOKEN_MAX_TTL_MS;
  let expiresAt = Date.parse(String(data.expires_at));
  if (Number.isNaN(expiresAt)) {
    const ttl = Number(data.expires_in);
    // Seconds or milliseconds: 1e7 seconds would be 115 days.
    expiresAt =
      ttl > 0 ? Date.now() + (ttl > 1e7 ? ttl : ttl * 1000) : maxExpiresAt;
  }
  return {
    jobToken: data.token,
    expiresAt: Math.min(expiresAt, maxExpiresAt),
  };
}

/** Resolve the Qoder userId for a job token (needed for COSY signing). */
async function fetchUserIdForJobToken(jobToken: string): Promise<string> {
  const failure = (status: number, reason: string) =>
    new ProviderError(
      "Qoder",
      status,
      `could not resolve the user id: ${reason}`,
      null,
      0,
    );

  let res: Response;
  try {
    res = await fetchWithTimeout(
      QODER_USERINFO_URL,
      {
        method: "GET",
        headers: {
          Authorization: `Bearer ${jobToken}`,
          Accept: "application/json",
          "User-Agent": "qodercli/1.0.0",
        },
      },
      FETCH_TIMEOUT_MS,
    );
  } catch {
    throw failure(502, "userinfo is unreachable");
  }
  if (!res.ok) {
    const rejected = res.status === 401 || res.status === 403;
    throw failure(rejected ? 401 : 502, `userinfo answered ${res.status}`);
  }
  const data = (await res.json().catch(() => ({}))) as {
    id?: string;
    userId?: string;
    user_id?: string;
  };
  const userId = data.id || data.userId || data.user_id;
  if (!userId) throw failure(502, "userinfo has no id");
  return userId;
}

async function loadCredential(
  apiKey: string,
): Promise<ResolvedQoderCredential> {
  let entry = jobTokenCache.get(apiKey);
  if (!entry || entry.expiresAt - Date.now() <= JOB_TOKEN_REFRESH_BUFFER_MS) {
    const token = isQoderPat(apiKey)
      ? await exchangeJobToken(apiKey)
      : { jobToken: apiKey, expiresAt: Date.now() + JOB_TOKEN_MAX_TTL_MS };
    entry = { ...token, userId: entry?.userId ?? "" };
    jobTokenCache.set(apiKey, entry);
  }

  if (!entry.userId) {
    try {
      entry.userId = await fetchUserIdForJobToken(entry.jobToken);
    } catch (err) {
      if (err instanceof ProviderError && err.status === 401) {
        invalidateQoderJobToken(apiKey);
      }
      throw err;
    }
  }
  return {
    accessToken: entry.jobToken,
    userId: entry.userId,
    machineId: deriveMachineId(entry.userId),
  };
}

/** Forget the job token of an API key, e.g. after upstream rejected it. */
export function invalidateQoderJobToken(apiKey: string): void {
  jobTokenCache.delete(apiKey);
}

/**
 * Resolve a raw API key to COSY-signable credentials, or throw a
 * `ProviderError` whose status says whether the key is bad (401) or Qoder is
 * unavailable (5xx).
 *
 *   - pt-... (PAT): exchanged for a short-lived job token, cached with the
 *     userId so every request from the same key reuses them.
 *   - jt-... (job token): used directly; userId resolved via userinfo.
 *   - anything else: rejected with a clear message — kcgrouter has no Qoder
 *     OAuth flow, so only PATs are supported as connection keys.
 */
export async function resolveQoderCredentials(
  apiKey: string,
): Promise<ResolvedQoderCredential> {
  const raw = String(apiKey || "");
  if (!isQoderPat(raw) && !isQoderJobToken(raw)) {
    throw new ProviderError(
      "Qoder",
      401,
      "expected a Personal Access Token (pt-...) as the API key. " +
        "Generate one at https://qoder.com/account/integrations",
      null,
      0,
    );
  }

  let pending = pendingCredentials.get(raw);
  if (!pending) {
    pending = loadCredential(raw).finally(() => pendingCredentials.delete(raw));
    pendingCredentials.set(raw, pending);
  }
  return pending;
}

/**
 * Models that chat accepts although many account catalogs leave them out. The
 * static block below is known to work for them (verified by 9router).
 */
const UNLISTED_MODELS = new Set(["smodel", "cmodel"]);

/** `model_config` block for a model the live catalog did not provide. */
export function staticModelConfig(modelKey: string): QoderModelConfig | null {
  const model = qoderModels.find((m) => m.id === modelKey);
  if (!model) return null;
  return {
    key: modelKey,
    display_name: model.name,
    model: "",
    format: "openai",
    source: "system",
    url: "",
    max_input_tokens: model.contextLength,
    ...(UNLISTED_MODELS.has(modelKey)
      ? { is_vl: true, is_reasoning: true }
      : { is_reasoning: false, max_output_tokens: model.maxOutputTokens }),
  };
}

/**
 * Fetch the live model list for a credential. Returns
 *   { models: [...], rawConfigs: Map<modelKey, modelConfigObject> }
 * or `null` when Qoder refuses. Rejects when it cannot be reached.
 */
async function fetchQoderCatalogRaw(
  credential: ResolvedQoderCredential,
): Promise<Pick<CatalogEntry, "models" | "rawConfigs"> | null> {
  // Job-token traffic is rejected by api3 ("Login expired" 403) — the
  // official qodercli serves it from api2 instead.
  const modelListUrl = isQoderJobToken(credential.accessToken)
    ? `${QODER_CHAT_BASE_ALT}/algo/api/v2/model/list`
    : QODER_MODEL_LIST_URL;

  const headers = {
    Accept: "application/json",
    "Accept-Encoding": "identity",
    ...buildCosyHeaders(Buffer.alloc(0), modelListUrl, {
      userId: credential.userId,
      authToken: credential.accessToken,
      machineId: credential.machineId,
    }),
  };

  const response = await fetchWithTimeout(
    modelListUrl,
    { method: "GET", headers },
    FETCH_TIMEOUT_MS,
  );
  if (!response.ok) return null;

  const body = (await response.json().catch(() => null)) as {
    chat?: unknown;
    assistant?: unknown;
  } | null;
  // The official client reads the `assistant` list. Whether chat accepts its
  // configs is unverified, so it only stands in for a missing `chat` list.
  const entries = [body?.chat, body?.assistant].find((v) => Array.isArray(v));
  if (!entries) return null;

  const models: CatalogEntry["models"] = [];
  const rawConfigs = new Map<string, QoderModelConfig>();
  for (const entry of entries) {
    if (!entry || typeof entry !== "object") continue;
    const rec = entry as Record<string, unknown>;
    const key = typeof rec.key === "string" ? rec.key : "";
    if (!key) continue;

    // `enable: false` only hides a model in the Qoder IDE; chat accepts it.
    rawConfigs.set(key, rec as QoderModelConfig);

    const display =
      typeof rec.display_name === "string" ? rec.display_name : key;
    const ctx = Number(rec.max_input_tokens) || 131_072;
    models.push({
      id: key,
      name: display,
      contextLength: ctx,
      isVL: !!rec.is_vl,
      isReasoning: !!rec.is_reasoning,
      maxOutputTokens: Number(rec.max_output_tokens) || 0,
      description: typeof rec.description === "string" ? rec.description : "",
    });
  }

  for (const model of qoderModels) {
    if (!UNLISTED_MODELS.has(model.id) || rawConfigs.has(model.id)) continue;
    models.push({
      id: model.id,
      name: model.name,
      contextLength: model.contextLength ?? 0,
      isVL: true,
      isReasoning: true,
      maxOutputTokens: model.maxOutputTokens ?? 0,
      description: "",
    });
  }

  return { models, rawConfigs };
}

/**
 * Resolve the live model catalog + raw configs for a credential. Caches
 * results for CACHE_TTL_MS so repeated chat requests don't re-fetch, and
 * deduplicates concurrent misses so parallel chat windows fan-out exactly
 * one upstream request per credential.
 *
 * When the fetch fails, an expired catalog is still returned, except with
 * `forceRefresh`: that caller wants to know, so it gets `null`.
 */
export async function resolveQoderModels(
  apiKey: string,
  options: { forceRefresh?: boolean } = {},
): Promise<CatalogEntry | null> {
  let credential: ResolvedQoderCredential;
  try {
    credential = await resolveQoderCredentials(apiKey);
  } catch {
    return null;
  }

  // Key on the stable userId so the 1h catalog cache survives job-token
  // rotation instead of re-fetching after every 24h re-exchange.
  const key = stableCacheKey(credential.userId);
  const cached = catalogCache.get(key);
  if (!options.forceRefresh && cached && cached.expiresAt > Date.now()) {
    return cached;
  }

  // Coalesce concurrent misses on the same credential into one upstream call.
  const existing = inflight.get(key);
  if (existing && !options.forceRefresh) return existing;

  const fetchPromise = (async () => {
    const fetched = await fetchQoderCatalogRaw(credential).catch(() => null);
    const now = Date.now();
    if (!fetched) {
      if (!cached) return null;
      cached.checkedAt = now;
      cached.expiresAt = Math.max(cached.expiresAt, now + CATALOG_RECHECK_MS);
      return options.forceRefresh ? null : cached;
    }
    const entry: CatalogEntry = {
      ...fetched,
      expiresAt: now + CACHE_TTL_MS,
      checkedAt: now,
    };
    catalogCache.set(key, entry);
    return entry;
  })();

  inflight.set(key, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    if (inflight.get(key) === fetchPromise) {
      inflight.delete(key);
    }
  }
}

/**
 * The model_config block to send for a model. A guessed block can silently
 * downgrade to another model, so the static ones are used only for models known
 * to be missing from the list, or when there is no list at all.
 */
export async function getQoderModelConfig(
  apiKey: string,
  modelKey: string,
): Promise<QoderModelConfig> {
  const catalog = await resolveQoderModels(apiKey);
  let config =
    catalog?.rawConfigs.get(modelKey) ??
    (!catalog || UNLISTED_MODELS.has(modelKey)
      ? staticModelConfig(modelKey)
      : null);

  // The model may be newer than the cached list.
  if (
    !config &&
    catalog &&
    Date.now() - catalog.checkedAt > CATALOG_RECHECK_MS
  ) {
    const fresh = await resolveQoderModels(apiKey, { forceRefresh: true });
    config = fresh?.rawConfigs.get(modelKey) ?? null;
  }

  if (!config) {
    // The list differs per account, so 404 lets the router try the next one.
    throw new ProviderError(
      "Qoder",
      catalog ? 404 : 502,
      catalog
        ? `model "${modelKey}" is not in this account's model list`
        : `model "${modelKey}" is unknown and the model list is unavailable`,
      null,
      0,
    );
  }
  return { ...config, key: modelKey };
}
