import { get, query } from "../../db/client";
import type { ProviderTransport } from "../../db/schema";
import {
  getCachedAntigravityQuota,
  parseResetTime,
} from "../providers/antigravity/quota";
import { commandCodeConfig } from "../providers/command-code/config";
import { kiroConfig, kiroIdentityHeaders } from "../providers/kiro";
import {
  QODER_QUOTA_USAGE_URL,
  QODER_USER_STATUS_URL,
} from "../providers/qoder/constants";
import {
  invalidateQoderJobToken,
  resolveQoderCredentials,
} from "../providers/qoder/model-catalog";
import { ensureFreshAccessToken } from "./antigravity-oauth.service";
import { decrypt } from "./crypto.service";

/**
 * How a quota row should be read.
 *
 * - `window`: a real consumption cap that refills. `used` and `total` are both
 *   meaningful, so progress against the cap is worth showing.
 * - `balance`: a stored amount that is drawn down and topped up (Command Code
 *   credits). There is no cap to fill, so only the amount on hand means
 *   anything — `used` is derived and must not be shown as progress.
 *
 * The distinction is set per provider here because only the fetcher knows the
 * upstream semantics; the UI must not infer it from the row name.
 */
export type ProviderQuotaKind = "window" | "balance";

export interface ProviderQuota {
  name: string;
  used: number;
  total: number;
  resetAt: string | null;
  kind: ProviderQuotaKind;
}

export interface ProviderUsageResult {
  provider: ProviderTransport;
  accountId: string;
  label: string;
  plan?: string;
  quotas: ProviderQuota[];
  /** Why `quotas` is empty, shown on the quota card. */
  message?: string;
}

/** GET a usage endpoint with a bearer token, or null when it is unreachable. */
async function usageGet(
  url: string,
  token: string,
  headers: Record<string, string> = {},
): Promise<Response | null> {
  try {
    return await fetch(url, {
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...headers,
      },
      signal: AbortSignal.timeout(15_000),
    });
  } catch {
    return null;
  }
}

/** A result without rows that tells the user what went wrong. */
function usageFailure(
  provider: ProviderTransport,
  name: string,
  res: Response | null,
): ProviderUsageResult {
  const rejected = res?.status === 401 || res?.status === 403;
  return {
    provider,
    accountId: "",
    label: "",
    quotas: [],
    message: !res
      ? `${name} usage API is unreachable.`
      : rejected
        ? `${name} refused the usage request (HTTP ${res.status}). Check the API key.`
        : `${name} usage request failed (HTTP ${res.status}).`,
  };
}

// --- Kiro usage ---

type Epoch = string | number;

interface KiroUsagePayload {
  usageBreakdownList?: Array<{
    resourceType?: string;
    currentUsageWithPrecision?: number;
    usageLimitWithPrecision?: number;
    freeTrialInfo?: {
      currentUsageWithPrecision?: number;
      usageLimitWithPrecision?: number;
      freeTrialExpiry?: Epoch;
    };
    /** One-off credits, spent once the monthly ones run out. */
    bonuses?: Array<{
      status?: string;
      usageLimit?: number;
      currentUsage?: number;
      expiresAt?: Epoch;
    }>;
  }>;
  subscriptionInfo?: { subscriptionTitle?: string };
  nextDateReset?: Epoch;
  resetDate?: Epoch;
}

/** Map a getUsageLimits payload into quota rows. Dates are epoch seconds. */
function parseKiroUsage(data: KiroUsagePayload): ProviderQuota[] {
  const resetAt = parseResetTime(data.nextDateReset || data.resetDate);
  const now = new Date().toISOString();
  const quotas: ProviderQuota[] = [];

  for (const item of data.usageBreakdownList ?? []) {
    const name = item.resourceType?.toLowerCase() || "unknown";
    quotas.push({
      name,
      used: item.currentUsageWithPrecision || 0,
      total: item.usageLimitWithPrecision || 0,
      resetAt,
      kind: "window",
    });

    if (item.freeTrialInfo) {
      quotas.push({
        name: `${name} (free trial)`,
        used: item.freeTrialInfo.currentUsageWithPrecision || 0,
        total: item.freeTrialInfo.usageLimitWithPrecision || 0,
        resetAt: parseResetTime(item.freeTrialInfo.freeTrialExpiry) || resetAt,
        kind: "window",
      });
    }

    const bonus: ProviderQuota = {
      name: `${name} (bonus)`,
      used: 0,
      total: 0,
      resetAt: null,
      kind: "window",
    };
    for (const b of item.bonuses ?? []) {
      const expiry = parseResetTime(b.expiresAt || null);
      if (b.status !== "ACTIVE" || (expiry && expiry <= now)) continue;
      bonus.used += b.currentUsage || 0;
      bonus.total += b.usageLimit || 0;
      if (expiry && (!bonus.resetAt || expiry < bonus.resetAt)) {
        bonus.resetAt = expiry;
      }
    }
    if (bonus.total > 0) quotas.push(bonus);
  }

  return quotas;
}

export async function fetchKiroUsage(
  apiKey: string,
  baseUrl: string = kiroConfig.baseUrl,
): Promise<ProviderUsageResult> {
  const params = new URLSearchParams({
    isEmailRequired: "true",
    origin: "AI_EDITOR",
    resourceType: "AGENTIC_REQUEST",
  });
  const hosts = [baseUrl.replace(/\/+$/, "")];
  // A key belongs to one region, so only us-east-1 keys may try the old host.
  if (baseUrl.includes(".us-east-1.")) {
    hosts.push("https://codewhisperer.us-east-1.amazonaws.com");
  }

  let failed: Response | null = null;
  for (const host of hosts) {
    const res = await usageGet(`${host}/getUsageLimits?${params}`, apiKey, {
      ...kiroIdentityHeaders("runtime"),
      tokentype: "API_KEY",
    });
    const data = res?.ok
      ? ((await res.json().catch(() => null)) as KiroUsagePayload | null)
      : null;
    if (data) {
      return {
        provider: "kiro",
        accountId: "",
        label: "",
        plan: data.subscriptionInfo?.subscriptionTitle || "Kiro",
        quotas: parseKiroUsage(data),
      };
    }
    // The old host answers 400 to API keys, so the first refusal says more.
    failed ??= res;
  }

  return usageFailure("kiro", "Kiro", failed);
}

// --- Command Code usage ---

const COMMAND_CODE_PLANS: Record<string, string> = {
  go: "Go",
  goat: "GOAT",
  pro: "Pro",
  provider: "Provider",
  max: "Max",
  ultra: "Ultra",
  "teams-pro": "Teams Pro",
};

/** Plan ids look like `individual-pro-v1`; the short form `pro` also occurs. */
function commandCodePlan(planId: string | undefined): string | undefined {
  const key = planId?.replace(/^individual-/, "").replace(/-v\d+$/, "");
  return COMMAND_CODE_PLANS[key ?? ""] ?? planId;
}

interface CommandCodeWindow {
  used?: number;
  cap?: number;
  resetAt?: Epoch;
}

export async function fetchCommandCodeUsage(
  apiKey: string,
  baseUrl: string = commandCodeConfig.baseUrl,
): Promise<ProviderUsageResult> {
  const base = baseUrl.replace(/\/+$/, "");
  const getUsage = async (path: string) => {
    const res = await usageGet(`${base}/v1${path}`, apiKey);
    // The previous API is being retired; it only serves as a fallback.
    return res?.status === 404 || res?.status === 410
      ? usageGet(`${base}/alpha${path}`, apiKey)
      : res;
  };
  const getJson = async <T>(path: string): Promise<T | null> => {
    const res = await getUsage(path);
    return res?.ok ? res.json().catch(() => null) : null;
  };

  // Team keys bill to an organization. Without one the query stays empty.
  const whoami = await getJson<{ org?: { id?: string } | null }>(
    "/whoami?limits=1",
  );
  const orgId = whoami?.org?.id;
  const query = orgId ? `?${new URLSearchParams({ orgId })}` : "";

  const [creditsRes, subscription] = await Promise.all([
    getUsage(`/billing/credits${query}`),
    getJson<{ data?: { planId?: string } }>(`/billing/subscriptions${query}`),
  ]);
  const data = creditsRes?.ok
    ? ((await creditsRes.json().catch(() => null)) as {
        credits?: {
          monthlyCredits?: number;
          purchasedCredits?: number;
          freeCredits?: number;
        };
        windowLimits?: {
          fiveHour?: CommandCodeWindow;
          weekly?: CommandCodeWindow;
        };
      } | null)
    : null;
  if (!data) return usageFailure("command-code", "Command Code", creditsRes);

  const quotas: ProviderQuota[] = [];
  for (const [name, window] of [
    ["5-hour", data.windowLimits?.fiveHour],
    ["weekly", data.windowLimits?.weekly],
  ] as const) {
    if (!window) continue;
    quotas.push({
      name,
      used: window.used || 0,
      total: window.cap || 0,
      resetAt: parseResetTime(window.resetAt || null),
      kind: "window",
    });
  }

  if (data.credits) {
    const c = data.credits;
    const balance =
      (c.monthlyCredits || 0) +
      (c.purchasedCredits || 0) +
      (c.freeCredits || 0);
    // Credits are a balance, not a window: the sum above is what is left on the
    // account, and nothing here reports how much was originally granted. The
    // old code set `used = total - monthlyCredits`, which invented a
    // consumption figure out of unrelated buckets. Report the balance as
    // `total` and leave `used` at 0 so the UI shows the amount on hand.
    quotas.push({
      name: "credit",
      used: 0,
      total: balance,
      resetAt: null,
      kind: "balance",
    });
  }

  return {
    provider: "command-code",
    accountId: "",
    label: "",
    plan: commandCodePlan(subscription?.data?.planId),
    quotas,
  };
}

// --- Qoder usage ---

/** 9999-12-31, which Qoder sends for quota that never expires. */
const QODER_NEVER_EXPIRES_MS = 253_402_214_400_000;

/**
 * Map a Qoder /api/v2/quota/usage payload into kcgrouter ProviderQuota rows.
 * Pure (no I/O) so it can be unit-tested against captured payloads.
 *
 * Payload shape (see 9router getQoderUsage):
 *   { userQuota: { used, total, remaining, unit }, orgResourcePackage: {...},
 *     addOnQuota: {...}, totalUsagePercentage, isQuotaExceeded, expiresAt }
 * `expiresAt` is a single absolute reset timestamp (ms) for the plan and
 * organization rows. Add-on credits have no expiry of their own.
 */
export function parseQoderUsageResponse(body: unknown): ProviderQuota[] {
  if (!body || typeof body !== "object") return [];
  const rec = body as Record<string, unknown>;

  const expiresAt = Number(rec.expiresAt);
  const resetAt =
    expiresAt > 0 && expiresAt < QODER_NEVER_EXPIRES_MS
      ? new Date(expiresAt).toISOString()
      : null;

  const quotas: ProviderQuota[] = [];
  // "credit" is a window even though Qoder calls the unit "credits": it
  // reports a real used/total pair.
  for (const [name, block, reset] of [
    ["credit", rec.userQuota, resetAt],
    ["Organization", rec.orgResourcePackage ?? rec.sharedQuota, resetAt],
    ["Add-on", rec.addOnQuota, null],
  ] as const) {
    const quota = (block && typeof block === "object" ? block : {}) as Record<
      string,
      unknown
    >;
    const used = Number(quota.used) || 0;
    const total = Number(quota.total ?? quota.cap) || 0;
    // Only surface rows that carry data: a zeroed 0/0 row would render as
    // "habis" (exhausted) on the quota card.
    if (total <= 0 && used <= 0) continue;
    quotas.push({
      name,
      // The card derives remaining as `total - used`, so clamp `used` to keep
      // percentages from going negative on reporting skew.
      used: total > 0 ? Math.min(used, total) : used,
      total,
      resetAt: reset,
      kind: "window",
    });
  }

  return quotas;
}

/**
 * Map a Qoder /api/v3/user/status payload into a human-readable plan label.
 * Pure (no I/O) so it can be unit-tested. Prefers the userTag, then the plan
 * id with its `PLAN_TIER_` prefix stripped and title-cased.
 */
export function parseQoderPlan(status: unknown): string | undefined {
  if (!status || typeof status !== "object") return undefined;
  const rec = status as Record<string, unknown>;

  const tag = String(rec.userTag ?? "").trim();
  if (tag) return tag;

  const raw = String(rec.plan ?? "").trim();
  if (!raw) return undefined;
  const stripped = raw.replace(/^PLAN_TIER_/i, "");
  if (!stripped) return undefined;
  return stripped
    .split(/[^a-z0-9]+/i)
    .filter(Boolean)
    .map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase())
    .join(" ");
}

// Exported for unit tests; wired into usageFetchers below.
export async function fetchQoderUsage(
  apiKey: string,
): Promise<ProviderUsageResult | null> {
  let res: Response | null;
  let jobToken: string;
  try {
    // The quota endpoints only accept short-lived job tokens (jt-...), so PAT
    // (pt-...) connections must be exchanged first — same path as chat.
    jobToken = (await resolveQoderCredentials(apiKey)).accessToken;
    res = await usageGet(QODER_QUOTA_USAGE_URL, jobToken);
    if (res?.status === 401 || res?.status === 403) {
      // The cached job token may have been revoked early.
      invalidateQoderJobToken(apiKey);
      jobToken = (await resolveQoderCredentials(apiKey)).accessToken;
      res = await usageGet(QODER_QUOTA_USAGE_URL, jobToken);
    }
  } catch (err) {
    return {
      ...usageFailure("qoder", "Qoder", null),
      message: err instanceof Error ? err.message : "Unknown error",
    };
  }
  if (!res?.ok) return usageFailure("qoder", "Qoder", res);

  const quotas = parseQoderUsageResponse(await res.json().catch(() => null));
  if (quotas.length === 0) return null;

  // The plan label is cosmetic, so a failed status fetch must not hide rows.
  const status = await usageGet(QODER_USER_STATUS_URL, jobToken);
  return {
    provider: "qoder",
    accountId: "",
    label: "",
    plan: status?.ok
      ? parseQoderPlan(await status.json().catch(() => null))
      : undefined,
    quotas,
  };
}

/**
 * Antigravity usage — per-model windows plus weekly and 5h buckets from Google's
 * Cloud Code API (see providers/antigravity/quota.ts for the payload shapes).
 * The credential is a Google access token that expires hourly, so refresh it
 * via the OAuth service before querying, and reuse the projectId stored at
 * login to skip the loadCodeAssist round-trip.
 *
 * Results are cached 3 minutes (9router parity); `forceRefresh` bypasses the
 * TTL for the dashboard's manual Refresh button.
 */
async function fetchAntigravityUsage(
  accountId: string,
  forceRefresh: boolean,
): Promise<ProviderUsageResult | null> {
  const credential = await ensureFreshAccessToken(accountId);
  if (!credential) return null;

  const result = await getCachedAntigravityQuota(
    accountId,
    credential.apiKey,
    credential.projectId,
    forceRefresh,
  );
  if (Object.keys(result.quotas).length === 0) return null;

  // Per-model windows and family buckets are all consumption caps, so every
  // row renders as a progress window (no balance rows for this provider).
  const quotas: ProviderQuota[] = Object.entries(result.quotas).map(
    ([key, quota]) => ({
      name: "displayName" in quota ? quota.displayName : key,
      used: quota.used,
      total: quota.total,
      resetAt: quota.resetAt,
      kind: "window" as const,
    }),
  );

  return {
    provider: "antigravity",
    accountId: "",
    label: "",
    plan: result.plan ?? undefined,
    quotas,
  };
}

interface UsageContext {
  accountId: string;
  baseUrl: string;
  forceRefresh: boolean;
}

const usageFetchers: Partial<
  Record<
    ProviderTransport,
    (apiKey: string, ctx: UsageContext) => Promise<ProviderUsageResult | null>
  >
> = {
  kiro: (apiKey, { baseUrl }) => fetchKiroUsage(apiKey, baseUrl),
  "command-code": (apiKey, { baseUrl }) =>
    fetchCommandCodeUsage(apiKey, baseUrl),
  qoder: (apiKey) => fetchQoderUsage(apiKey),
  antigravity: (_apiKey, { accountId, forceRefresh }) =>
    fetchAntigravityUsage(accountId, forceRefresh),
};

/**
 * Whether a provider transport has a usage tracker (i.e. a fetcher above).
 * Used to decide which connections appear on the Quota page.
 */
export function isTrackedTransport(transport: ProviderTransport): boolean {
  return usageFetchers[transport] != null;
}

interface UsageAccountRow {
  id: string;
  transport: ProviderTransport;
  base_url: string;
  label: string;
  credential_enc: string;
}

const USAGE_ACCOUNT_SQL = `SELECT pa.id, p.transport, p.base_url, pa.label, pa.credential_enc
   FROM provider_accounts pa
   JOIN providers p ON p.id = pa.provider_id`;

async function fetchAccountUsage(
  account: UsageAccountRow,
  forceRefresh: boolean,
): Promise<ProviderUsageResult | null> {
  const result = await usageFetchers[account.transport]?.(
    decrypt(account.credential_enc),
    { accountId: account.id, baseUrl: account.base_url, forceRefresh },
  );
  return result
    ? { ...result, accountId: account.id, label: account.label }
    : null;
}

export async function getProviderUsage(
  accountId: string,
  forceRefresh = false,
): Promise<ProviderUsageResult | null> {
  const account = get<UsageAccountRow>(
    `${USAGE_ACCOUNT_SQL} WHERE pa.id = ?`,
    accountId,
  );
  return account ? fetchAccountUsage(account, forceRefresh) : null;
}

export async function getAllProviderUsage(
  forceRefresh = false,
): Promise<ProviderUsageResult[]> {
  const accounts = query<UsageAccountRow>(
    `${USAGE_ACCOUNT_SQL} WHERE pa.status = 'active'`,
  );

  const results: ProviderUsageResult[] = [];
  for (const account of accounts) {
    try {
      const result = await fetchAccountUsage(account, forceRefresh);
      if (result) results.push(result);
    } catch {
      // skip failed accounts
    }
  }

  return results;
}
