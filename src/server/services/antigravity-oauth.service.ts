/**
 * Account-level OAuth maintenance for antigravity accounts.
 *
 * `credential_enc` stores the live Google access token (what adapters use as
 * `apiKey`); `oauth_enc` stores an encrypted JSON blob with the long-lived
 * refresh token, email, and projectId. Before a request goes out the router
 * calls `ensureFreshAccessToken`, which transparently POSTs to Google's token
 * endpoint when the stored access token is at (or past) the end of its life —
 * no browser involved.
 *
 * Concurrency: concurrent requests racing on the same expiring account all
 * share one in-flight refresh promise, and a just-refreshed token is reused
 * within a small clock-skew window instead of refreshing again.
 *
 * An account whose login could not find its Cloud Code project is looked up
 * again here, because Google serves nothing without one.
 */

import { get, run } from "../../db/client";
import {
  type AntigravityCredential,
  refreshAccessToken,
  resolveProjectId,
} from "../providers/antigravity/oauth";
import { decrypt, encrypt } from "./crypto.service";
import * as EventBus from "./event-bus";

export interface AntigravityOAuthBlob {
  refreshToken: string;
  email?: string;
  projectId?: string;
}

/** Refresh when the token has this much lifetime left (9router: 300s). */
const REFRESH_LEAD_MS = 300_000;
/** A token freshly written by another request within this window is reused. */
const CLOCK_SKEW_MS = 5_000;

/** A request waits at most this long for a missing project to be found. */
const PROJECT_DISCOVERY_TIMEOUT_MS = 9_000;
const PROJECT_RETRY_MS = 5 * 60_000;

const inflightRefreshes = new Map<string, Promise<void>>();
const inflightDiscoveries = new Map<string, Promise<string | undefined>>();
/** Account id → time before which a failed discovery is not repeated. */
const discoveryRetryAt = new Map<string, number>();

interface OAuthAccountRow {
  id: string;
  credential_enc: string;
  oauth_enc: string | null;
  oauth_expires_at: string | null;
}

export function parseOAuthBlob(
  encrypted: string | null,
): AntigravityOAuthBlob | null {
  if (!encrypted) return null;
  try {
    const raw = decrypt(encrypted);
    const parsed = JSON.parse(raw) as Partial<AntigravityOAuthBlob>;
    if (!parsed.refreshToken) return null;
    return {
      refreshToken: parsed.refreshToken,
      email: parsed.email,
      projectId: parsed.projectId,
    };
  } catch {
    return null;
  }
}

export function serializeOAuthBlob(blob: AntigravityOAuthBlob): string {
  return encrypt(JSON.stringify(blob));
}

function shouldRefresh(row: OAuthAccountRow): boolean {
  if (!row.oauth_expires_at) return false;
  const expiresAt = new Date(row.oauth_expires_at).getTime();
  if (!Number.isFinite(expiresAt)) return false;
  return Date.now() >= expiresAt - REFRESH_LEAD_MS;
}

/**
 * Persist new tokens for an OAuth account: access token into credential_enc
 * (+ oauth_expires_at), refresh token/email/projectId into oauth_enc.
 */
export function storeOAuthTokens(
  accountId: string,
  tokens: { accessToken: string; refreshToken: string; expiresIn: number },
  extra?: { email?: string; projectId?: string },
): void {
  const existing = parseOAuthBlob(
    get<{ oauth_enc: string | null }>(
      "SELECT oauth_enc FROM provider_accounts WHERE id = ?",
      accountId,
    )?.oauth_enc ?? null,
  );

  const blob: AntigravityOAuthBlob = {
    refreshToken: tokens.refreshToken || existing?.refreshToken || "",
    email: extra?.email ?? existing?.email,
    projectId: extra?.projectId ?? existing?.projectId,
  };
  if (!blob.refreshToken)
    throw new Error("Cannot store OAuth account without a refresh token");

  const expiresAt = new Date(
    Date.now() + tokens.expiresIn * 1000,
  ).toISOString();

  run(
    `UPDATE provider_accounts
     SET credential_enc = ?, oauth_enc = ?, oauth_expires_at = ?, status = 'active',
         last_error = NULL, last_error_at = NULL, cooldown_until = NULL, backoff_level = 0
     WHERE id = ?`,
    encrypt(tokens.accessToken),
    serializeOAuthBlob(blob),
    expiresAt,
    accountId,
  );

  EventBus.publish("account:recovered", { accountId });
}

function readRow(accountId: string): OAuthAccountRow | undefined | null {
  return get<OAuthAccountRow>(
    "SELECT id, credential_enc, oauth_enc, oauth_expires_at FROM provider_accounts WHERE id = ?",
    accountId,
  );
}

/** Find and store a missing project; concurrent callers share one lookup. */
function discoverProjectId(
  accountId: string,
  accessToken: string,
): Promise<string | undefined> {
  const inflight = inflightDiscoveries.get(accountId);
  if (inflight) return inflight;
  if (Date.now() < (discoveryRetryAt.get(accountId) ?? 0)) {
    return Promise.resolve(undefined);
  }

  const discovery = (async () => {
    const projectId = await resolveProjectId(
      accessToken,
      AbortSignal.timeout(PROJECT_DISCOVERY_TIMEOUT_MS),
    );
    if (!projectId) {
      discoveryRetryAt.set(accountId, Date.now() + PROJECT_RETRY_MS);
      return undefined;
    }
    discoveryRetryAt.delete(accountId);
    // Re-read: a token refresh may have rewritten the blob in the meantime.
    const blob = parseOAuthBlob(readRow(accountId)?.oauth_enc ?? null);
    if (blob) {
      run(
        "UPDATE provider_accounts SET oauth_enc = ? WHERE id = ?",
        serializeOAuthBlob({ ...blob, projectId }),
        accountId,
      );
    }
    return projectId;
  })().finally(() => inflightDiscoveries.delete(accountId));

  inflightDiscoveries.set(accountId, discovery);
  return discovery;
}

/**
 * Refresh the access token if needed, deduplicating concurrent callers.
 * Returns the (possibly updated) decrypted credential, or null when the
 * account does not exist. Accounts without OAuth data get their stored
 * credential back.
 */
export async function ensureFreshAccessToken(
  accountId: string,
): Promise<AntigravityCredential | null> {
  let row = readRow(accountId);
  if (!row) return null;

  const blob = parseOAuthBlob(row.oauth_enc);
  if (!blob) {
    // Not an OAuth account (or unrecoverable blob) — use the stored credential.
    return { apiKey: decrypt(row.credential_enc), accountId };
  }

  let refresh = inflightRefreshes.get(accountId);
  if (!refresh && shouldRefresh(row)) {
    refresh = (async () => {
      const tokens = await refreshAccessToken(blob.refreshToken);
      storeOAuthTokens(accountId, tokens);
    })().finally(() => inflightRefreshes.delete(accountId));
    inflightRefreshes.set(accountId, refresh);
  }
  if (refresh) {
    await refresh;
    row = readRow(accountId);
    if (!row) return null;
  }

  const apiKey = decrypt(row.credential_enc);
  const projectId =
    parseOAuthBlob(row.oauth_enc)?.projectId ??
    (await discoverProjectId(accountId, apiKey));
  return { apiKey, accountId, projectId };
}

/** Best-effort check whether an account row carries OAuth data. */
export function isOAuthAccount(accountId: string): boolean {
  const row = get<{ oauth_enc: string | null }>(
    "SELECT oauth_enc FROM provider_accounts WHERE id = ?",
    accountId,
  );
  return parseOAuthBlob(row?.oauth_enc ?? null) !== null;
}

export { CLOCK_SKEW_MS };
