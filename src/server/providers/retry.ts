/**
 * Shared fetch-with-retry for provider adapters.
 *
 * Mirrors 9router's `BaseExecutor` retry strategy:
 *   - Retry is config-driven per HTTP status code (`{ attempts, delayMs }`).
 *   - 429 is deliberately *not* retried in place (attempts 0) — a rate limit
 *     is a signal to fall over to the next account via the router, not to
 *     hammer the same account. See the account cooldown/backoff logic in
 *     provider-registry.service.ts.
 *   - Network errors / connect timeouts are mapped to the 502 retry rule,
 *     exactly like 9router converts fetch exceptions into the 502 config.
 *
 * The helper only returns the final `Response` for HTTP responses (retrying
 * transparently first) — the caller keeps its existing `!res.ok` error
 * handling untouched. It throws only when every retryable attempt failed at
 * the transport level (network error / timeout) or the caller aborted.
 *
 * Retry observability: every returned `Response` carries a `RetryMeta`
 * (status, parsed `Retry-After`, total retries performed) in a WeakMap.
 * `providerError()` turns a non-ok response into a `ProviderError` that
 * exposes the same metadata, and `carryRetryMeta()` forwards the metadata
 * onto the object an adapter returns (stream / canonical response) so the
 * router can record how many retries a *successful* request went through.
 */

export interface RetryRule {
  /** Number of retries *after* the initial attempt (0 = no retry). */
  attempts: number;
  delayMs: number;
}

/**
 * Per-status retry overrides, keyed by HTTP status code. Merged on top of
 * DEFAULT_RETRY_CONFIG. This is the shape stored per provider record
 * (`providers.retry_config`) and editable from the provider settings UI.
 */
export type RetryConfig = Partial<Record<number, RetryRule>>;

export const DEFAULT_RETRY_CONFIG: Record<number, RetryRule> = {
  429: { attempts: 0, delayMs: 0 },
  502: { attempts: 3, delayMs: 3000 },
  503: { attempts: 3, delayMs: 2000 },
  504: { attempts: 2, delayMs: 3000 },
};

export interface FetchWithRetryOptions {
  /** Used in error messages, e.g. "OpenAI API timeout: ...". */
  providerName: string;
  /**
   * Per-attempt budget to receive response headers. Default 60s. A request
   * given more than the default is a long generation: it is not replayed when
   * it times out, because the upstream has already billed the work.
   */
  timeoutMs?: number;
  /** Per-status overrides merged on top of DEFAULT_RETRY_CONFIG. */
  retry?: RetryConfig;
  /** Optional caller signal (client disconnect) — propagated, not retried. */
  signal?: AbortSignal;
}

const DEFAULT_TIMEOUT_MS = 60_000;

/**
 * Header budget for non-streaming completions: the upstream sends headers only
 * once the whole answer is generated.
 */
export const LONG_REQUEST_TIMEOUT_MS = 600_000;

/** Bun's fetch gives up on its own after this long unless told otherwise. */
export const BUN_FETCH_TIMEOUT_MS = 300_000;

// 9router-style Retry-After support: prefer the server's suggested delay over
// the fixed config. The in-request retry delay is capped so a huge hint can't
// stall the current request (mirrors the antigravity `computeRetryDelay` cap in
// 9router), but the value carried in RetryMeta is the *raw* hint — the router
// uses it to floor the account cooldown, where a long Retry-After is exactly
// the information we want to honor.
const MAX_RETRY_AFTER_MS = 10_000;

// Retry delay jitter: ±25% around the configured delay. Retrying a burst of
// failed requests at identical +3s creates a thundering herd against an
// upstream that is already struggling — jitter spreads the retries out.
function jittered(delayMs: number): number {
  if (delayMs <= 0) return 0;
  const factor = 0.75 + Math.random() * 0.5; // 0.75..1.25
  return Math.round(delayMs * factor);
}

/** Parse a `Retry-After` header to milliseconds, uncapped. */
function parseRetryAfterMs(res: Response): number | null {
  const header = res.headers.get("retry-after");
  if (!header) return null;
  const seconds = Number(header);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  const dateMs = new Date(header).getTime();
  if (Number.isFinite(dateMs) && dateMs > Date.now()) {
    return dateMs - Date.now();
  }
  return null;
}

function resolveRetryDelayMs(res: Response, fallbackMs: number): number {
  const fromHeader = parseRetryAfterMs(res);
  if (fromHeader !== null) return Math.min(fromHeader, MAX_RETRY_AFTER_MS);
  return jittered(fallbackMs);
}

function resolveRetryRule(
  config: Record<number, RetryRule>,
  status: number,
): RetryRule {
  return config[status] ?? { attempts: 0, delayMs: 0 };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// --- Retry observability metadata ---

export interface RetryMeta {
  /** Final HTTP status of the response that returned. */
  status: number;
  /** Parsed `Retry-After` hint (capped at MAX_RETRY_AFTER_MS), or null. */
  retryAfterMs: number | null;
  /** Total retries performed (network + status) before this response. */
  retries: number;
}

const responseMeta = new WeakMap<object, RetryMeta>();

/** Attach retry metadata to a returned object (response, stream, ...). */
export function setRetryMeta(target: object, meta: RetryMeta): void {
  responseMeta.set(target, meta);
}

/** Read retry metadata attached by setRetryMeta/carryRetryMeta, if any. */
export function readRetryMeta(target: unknown): RetryMeta | null {
  if (target && typeof target === "object") {
    return responseMeta.get(target as object) ?? null;
  }
  return null;
}

/** Forward retry metadata from `source` onto `target` (e.g. parsed JSON → stream). */
export function carryRetryMeta<T extends object>(
  target: T,
  source: unknown,
): T {
  const meta = readRetryMeta(source);
  if (meta) responseMeta.set(target, meta);
  return target;
}

/**
 * Error thrown by adapters for a non-ok upstream response. Carries structured
 * metadata (status, Retry-After, retries) so the router can classify the error
 * by status code and size the account cooldown without parsing free text.
 */
export class ProviderError extends Error {
  readonly status: number;
  readonly retryAfterMs: number | null;
  readonly retries: number;
  /** Set by an adapter when the status alone would be classified wrongly. */
  readonly kind?: ErrorKind;

  constructor(
    providerName: string,
    status: number,
    text: string,
    retryAfterMs: number | null,
    retries: number,
    kind?: ErrorKind,
  ) {
    super(`${providerName} API error ${status}: ${text}`);
    this.name = "ProviderError";
    this.status = status;
    this.retryAfterMs = retryAfterMs;
    this.retries = retries;
    this.kind = kind;
  }
}

/** The error object of a Google JSON body, sometimes wrapped in an array. */
function parseGoogleError(text: string): {
  message?: unknown;
  details: Record<string, unknown>[];
} | null {
  try {
    const data = JSON.parse(text);
    const error = (Array.isArray(data) ? data[0] : data)?.error;
    if (!error || typeof error !== "object") return null;
    const details = Array.isArray(error.details) ? error.details : [];
    return {
      message: error.message,
      details: details.filter((d: unknown) => d && typeof d === "object"),
    };
  } catch {
    return null;
  }
}

// Google's quotas are per model family but a cooldown blocks the whole account,
// so a multi-hour hint for one family must not take the others down with it.
const MAX_GOOGLE_RETRY_MS = 240_000;

const DURATION_UNIT_MS: Record<string, number> = {
  d: 86_400_000,
  h: 3_600_000,
  m: 60_000,
  s: 1_000,
};

/**
 * Google puts the wait time in the JSON body instead of a `Retry-After`
 * header. Returns null when the body carries no usable hint.
 */
export function parseGoogleRetryMs(text: string): number | null {
  const error = parseGoogleError(text);
  if (!error) return null;

  for (const { metadata } of error.details) {
    const reset = (metadata as { quotaResetTimeStamp?: unknown } | undefined)
      ?.quotaResetTimeStamp;
    const ms = typeof reset === "string" ? Date.parse(reset) - Date.now() : 0;
    if (ms > 0) return Math.min(ms, MAX_GOOGLE_RETRY_MS);
  }
  for (const { retryDelay } of error.details) {
    const seconds = /^(\d+(?:\.\d+)?)s$/.exec(String(retryDelay))?.[1];
    if (seconds) {
      return Math.min(Math.ceil(Number(seconds) * 1000), MAX_GOOGLE_RETRY_MS);
    }
  }
  const after = /reset after ((?:\d+(?:\.\d+)?[dhms]\s*)+)/i.exec(
    String(error.message),
  )?.[1];
  if (!after) return null;
  let total = 0;
  for (const [, amount, unit] of after.matchAll(/([\d.]+)([dhms])/gi)) {
    total +=
      Number(amount) * (DURATION_UNIT_MS[unit?.toLowerCase() ?? ""] ?? 0);
  }
  return Math.min(Math.ceil(total), MAX_GOOGLE_RETRY_MS);
}

function bodyRetryMs(status: number, text: string): number | null {
  return status === 429 || status === 503 ? parseGoogleRetryMs(text) : null;
}

/** Google answers a bad or expired API key with 400, not 401. */
function bodyKind(status: number, text: string): ErrorKind | undefined {
  if (status !== 400) return undefined;
  const badKey = parseGoogleError(text)?.details.some(
    (d) => d.reason === "API_KEY_INVALID" || d.reason === "API_KEY_EXPIRED",
  );
  return badKey ? "auth" : undefined;
}

/**
 * Build a `ProviderError` for a non-ok `Response`, pulling retry metadata from
 * the WeakMap that `fetchWithRetry` populated. Keeps the message format
 * identical to the previous `Error("X API error <status>: <text>")` so any
 * string-based matching elsewhere keeps working. Pass `kind` when the body says
 * the status does not mean what it usually means (e.g. a 403 content refusal).
 */
export function providerError(
  providerName: string,
  res: Response,
  text: string,
  kind?: ErrorKind,
): ProviderError {
  const meta = readRetryMeta(res);
  return new ProviderError(
    providerName,
    res.status,
    text,
    meta?.retryAfterMs ?? bodyRetryMs(res.status, text),
    meta?.retries ?? 0,
    kind ?? bodyKind(res.status, text),
  );
}

/** Status for in-band errors that name a type instead of carrying a number. */
const IN_BAND_STATUS: Record<string, number> = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  rate_limit_error: 429,
  rate_limit_exceeded: 429,
  insufficient_quota: 429,
  overloaded_error: 529,
};

/**
 * Build a `ProviderError` from an error object (or string) delivered inside a
 * 200 response: an SSE `error` event or a JSON body with an `error` field.
 * Unknown shapes become a 502.
 */
export function inBandError(
  providerName: string,
  error: unknown,
): ProviderError {
  const e = (error && typeof error === "object" ? error : {}) as Record<
    string,
    unknown
  >;
  const numeric = [e.status, e.statusCode, e.code]
    .map(Number)
    .find((n) => n >= 400 && n <= 599);
  const status =
    numeric ??
    IN_BAND_STATUS[String(e.type)] ??
    IN_BAND_STATUS[String(e.code)] ??
    502;
  const message =
    typeof e.message === "string"
      ? e.message
      : typeof error === "string"
        ? error
        : JSON.stringify(error);
  const text = typeof e.type === "string" ? `${e.type}: ${message}` : message;
  const body = JSON.stringify({ error });
  return new ProviderError(
    providerName,
    status,
    text,
    bodyRetryMs(status, body),
    0,
    bodyKind(status, body),
  );
}

// --- Error classification ---

/**
 * What a failure says about the account. `request` means the request itself was
 * rejected, so the account stays healthy and gets no cooldown.
 */
export type ErrorKind = "auth" | "rate_limit" | "server_error" | "request";

/** Quota wording some upstreams send with a 4xx other than 429. */
const QUOTA_TEXT =
  /rate.?limit|too many requests|(?:tokens|requests) per minute|exceeded your current quota|quota exceeded|insufficient credit|credit balance is too low|at capacity|overloaded/i;

/** Wording for a bad key or a disabled account in a 400. */
const ACCOUNT_TEXT =
  /incorrect api key|invalid api key|api key (?:not valid|expired|has expired)|(?:organization|account|workspace) has been (?:disabled|deactivated|suspended)/i;

/** Upstream HTTP status behind an error, or null for transport failures. */
export function errorStatus(err: unknown): number | null {
  if (err instanceof ProviderError) return err.status;
  const message = err instanceof Error ? err.message : String(err);
  const match = message.match(/API error (\d{3})/);
  return match ? Number(match[1]) : null;
}

/** Accepts any thrown value or a recorded error message. */
export function classifyError(err: unknown): ErrorKind {
  if (err instanceof ProviderError && err.kind) return err.kind;
  const message = err instanceof Error ? err.message : String(err);
  const status = errorStatus(err);

  // Prefer the status over free-text matching: an upstream body mentioning
  // "401" or "rate limit" inside a 502 must not be misclassified, since the
  // kind drives the account cooldown duration.
  if (status !== null) {
    if (status === 401 || status === 402 || status === 403) return "auth";
    if (status === 429 || status === 529) return "rate_limit";
    if (status >= 400 && status < 500 && status !== 408) {
      if (QUOTA_TEXT.test(message)) return "rate_limit";
      return ACCOUNT_TEXT.test(message) ? "auth" : "request";
    }
    return "server_error";
  }
  if (message.includes("Unauthorized")) return "auth";
  if (message.includes("rate limit")) return "rate_limit";
  return "server_error";
}

/** Fails a body that stays silent for as long as Bun would have allowed. */
function withIdleTimeout(res: Response, providerName: string): Response {
  if (!res.body) return res;
  const reader = res.body.getReader();
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const silence = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${providerName} API timeout: body stalled`)),
          BUN_FETCH_TIMEOUT_MS,
        );
      });
      try {
        const { done, value } = await Promise.race([reader.read(), silence]);
        if (done) controller.close();
        else controller.enqueue(value);
      } catch (err) {
        reader.cancel().catch(() => {});
        throw err;
      } finally {
        clearTimeout(timer);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
  return new Response(body, res);
}

export async function fetchWithRetry(
  url: string,
  init: { method: string; headers: Record<string, string>; body?: BodyInit },
  opts: FetchWithRetryOptions,
): Promise<Response> {
  const retryConfig: Record<number, RetryRule> = {
    ...DEFAULT_RETRY_CONFIG,
  };
  for (const [status, rule] of Object.entries(opts.retry ?? {})) {
    if (rule != null) retryConfig[Number(status)] = rule;
  }
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  // Bun's timeout also covers the wait for headers, so a longer budget has to
  // turn it off and watch the body here instead.
  const outlivesBun = timeoutMs > BUN_FETCH_TIMEOUT_MS;
  // Track retries per status bucket so a 502 after a 503 doesn't reset the
  // budget (same bucketing as 9router's retryAttemptsByUrl).
  const attemptsByStatus = new Map<number, number>();
  let totalRetries = 0;

  for (;;) {
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(new Error("fetch connect timeout")),
      timeoutMs,
    );

    const onCallerAbort = () => controller.abort();
    if (opts.signal) {
      if (opts.signal.aborted) {
        clearTimeout(timer);
        throw new DOMException("The operation was aborted.", "AbortError");
      }
      opts.signal.addEventListener("abort", onCallerAbort, { once: true });
    }

    let res: Response;
    try {
      res = await fetch(url, {
        ...init,
        signal: controller.signal,
        ...(outlivesBun ? { timeout: false } : {}),
      });
      if (outlivesBun) res = withIdleTimeout(res, opts.providerName);
    } catch (err) {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onCallerAbort);
      // Client disconnect — propagate as-is, never retry.
      if (opts.signal?.aborted) throw err;

      // Network errors / connect timeouts use the 502 retry rule.
      const rule = resolveRetryRule(retryConfig, 502);
      const used = attemptsByStatus.get(502) ?? 0;
      const timedOut = controller.signal.aborted;
      const replayable = !timedOut || timeoutMs <= DEFAULT_TIMEOUT_MS;
      if (!replayable || used >= rule.attempts) {
        throw new Error(
          timedOut
            ? // The query string may carry an API key.
              `${opts.providerName} API timeout: no response from ${url.split("?")[0]}`
            : `${opts.providerName} API request failed after ${used + 1} attempt(s): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      attemptsByStatus.set(502, used + 1);
      totalRetries++;
      await sleep(jittered(rule.delayMs));
      continue;
    }

    clearTimeout(timer);
    opts.signal?.removeEventListener("abort", onCallerAbort);

    if (res.ok) {
      setRetryMeta(res, {
        status: res.status,
        retryAfterMs: null,
        retries: totalRetries,
      });
      return res;
    }

    const rule = resolveRetryRule(retryConfig, res.status);
    const used = attemptsByStatus.get(res.status) ?? 0;
    if (used >= rule.attempts) {
      setRetryMeta(res, {
        status: res.status,
        retryAfterMs: parseRetryAfterMs(res),
        retries: totalRetries,
      });
      return res;
    }
    attemptsByStatus.set(res.status, used + 1);
    totalRetries++;
    await sleep(resolveRetryDelayMs(res, rule.delayMs));
  }
}
