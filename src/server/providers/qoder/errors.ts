/**
 * Qoder reports the real reason of a failure as a numeric `code` in the body.
 * The HTTP or envelope status is mostly a generic 403, so mapping by status
 * alone would treat a used-up quota or a busy model as a bad key.
 */

import { ProviderError } from "../retry";

/** Daily limit, credits or free trial used up. */
const QUOTA_CODES = new Set([
  "110",
  "112",
  "114",
  "115",
  "116",
  "117",
  "119",
  "122",
]);
const QUEUED_CODE = "10605";
const CODE_STATUS: Record<string, number> = {
  "101": 502, // signature invalid: not a bad key
  "103": 502, // duplicate request: not a bad key
  "105": 401, // login expired
  "406": 400, // sensitive content
};

const QUOTA_COOLDOWN_MS = 5 * 60 * 1000;
const QUEUE_DELAY_MS = { default: 30_000, min: 15_000, max: 60_000 };

export class QoderError extends ProviderError {
  /** Set when the model is only queued: how long to wait before a replay. */
  readonly queueDelayMs: number | null;

  constructor(
    status: number,
    text: string,
    retryAfterMs: number | null,
    retries: number,
    queueDelayMs: number | null = null,
  ) {
    super(
      "Qoder",
      status,
      text,
      retryAfterMs,
      retries,
      // A queue belongs to one model; a cooldown would block the whole account.
      queueDelayMs === null ? undefined : "request",
    );
    this.queueDelayMs = queueDelayMs;
  }
}

function queueDelayMs(body: string): number {
  const seconds =
    /retryAfterSeconds\W+(\d+)/.exec(body)?.[1] ??
    /waitTime\W+(\d+)/.exec(body)?.[1];
  const ms = seconds ? Number(seconds) * 1000 : QUEUE_DELAY_MS.default;
  return Math.min(QUEUE_DELAY_MS.max, Math.max(QUEUE_DELAY_MS.min, ms));
}

/**
 * Build the error for a failed response, either a non-2xx one or an error
 * envelope inside a 200 stream. The body is often JSON encoded two or three
 * times, so fields are matched with any amount of quoting around them.
 */
export function qoderError(
  status: number,
  body: string,
  meta: { retryAfterMs: number | null; retries: number } | null = null,
): QoderError {
  const text = body.slice(0, 300) || "no error message";
  const retryAfterMs = meta?.retryAfterMs ?? null;
  const retries = meta?.retries ?? 0;
  const codes = [...body.matchAll(/\bcode[\\"]+\s*:\s*[\\"]*(\d+)/g)].map(
    (m) => m[1] ?? "",
  );

  // Quota first: those bodies can carry isQueued as well.
  const queued = codes.includes(QUEUED_CODE);
  if (
    codes.some((code) => QUOTA_CODES.has(code)) ||
    (!queued && body.includes("pricingUrl"))
  ) {
    return new QoderError(
      429,
      text,
      retryAfterMs ?? QUOTA_COOLDOWN_MS,
      retries,
    );
  }
  if (queued || /isQueued[\\"]+\s*:\s*true/.test(body)) {
    return new QoderError(503, text, null, retries, queueDelayMs(body));
  }

  const known = codes.map((code) => CODE_STATUS[code]).find(Boolean);
  const mapped =
    known ??
    (/login expired/i.test(body)
      ? 401
      : status >= 400 && status <= 599
        ? status
        : 502);
  return new QoderError(mapped, text, retryAfterMs, retries);
}
