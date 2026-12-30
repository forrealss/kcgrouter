/**
 * Antigravity OAuth (Google authorization-code flow) — ported from 9router's
 * src/lib/oauth/providers/antigravity.js.
 *
 * Flow:
 *   1. Start a local callback server and build the Google authorize URL
 *   2. The user opens the URL in a browser and consents
 *   3. Google redirects to the local callback with ?code=...
 *   4. The code is exchanged for access/refresh tokens
 *   5. loadCodeAssist resolves the user's Cloud Code projectId (best effort);
 *      an account without one is onboarded, which creates it
 *
 * The client id/secret are the public CLI credentials of the Antigravity IDE —
 * the same constants 9router ships.
 */

import { randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { ANTIGRAVITY_USER_AGENT } from "./config";

// --- Constants (public Antigravity IDE CLI client) ---

export const ANTIGRAVITY_CLIENT_ID =
  "1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com";
export const ANTIGRAVITY_CLIENT_SECRET = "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";

const AUTHORIZE_URL = "https://accounts.google.com/o/oauth2/v2/auth";
const TOKEN_URL = "https://oauth2.googleapis.com/token";
const USER_INFO_URL = "https://www.googleapis.com/oauth2/v1/userinfo";
const LOAD_CODE_ASSIST_URL =
  "https://cloudcode-pa.googleapis.com/v1internal:loadCodeAssist";
const ONBOARD_USER_URL =
  "https://cloudcode-pa.googleapis.com/v1internal:onboardUser";

const SCOPES = [
  "https://www.googleapis.com/auth/cloud-platform",
  "https://www.googleapis.com/auth/userinfo.email",
  "https://www.googleapis.com/auth/userinfo.profile",
  "https://www.googleapis.com/auth/cclog",
  "https://www.googleapis.com/auth/experimentsandconfigs",
];

export const OAUTH_CALLBACK_PORT = 51193;
export const OAUTH_TIMEOUT_MS = 300_000;

/** Seconds before the callback page attempts to close itself. */
export const OAUTH_CALLBACK_CLOSE_SECONDS = 10;

// --- callback page (self-contained, themed like the dashboard) ---

export type CallbackPageKind = "success" | "error";

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const ICON_CHECK =
  '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>';
const ICON_ALERT =
  '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>';

/**
 * The dashboard's design tokens (styles/globals.css), inlined because the
 * callback server runs on its own port and cannot load app assets. Light and
 * dark follow the OS (`prefers-color-scheme`) — the callback origin has no
 * access to the dashboard's stored theme, and the app's default "system"
 * mode resolves the same way.
 */
function renderCallbackPage(
  kind: CallbackPageKind,
  title: string,
  description: string,
  detail?: string,
): string {
  const success = kind === "success";
  const closeSeconds = OAUTH_CALLBACK_CLOSE_SECONDS;
  const detailBlock = detail
    ? `<p class="detail">${escapeHtml(detail)}</p>`
    : "";

  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>kcgrouter — Antigravity login</title>
<style>
  * { box-sizing: border-box; }
  body {
    margin: 0; min-height: 100vh; display: grid; place-items: center; padding: 24px;
    font-family: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
    background: oklch(0.985 0.004 264); color: oklch(0.28 0.024 264);
  }
  .card {
    width: 100%; max-width: 400px;
    background: oklch(1 0 0);
    border: 1px solid oklch(0.89 0.012 264);
    border-radius: 0.75rem;
    padding: 32px 28px;
    text-align: center;
    box-shadow: 0 1px 2px oklch(0 0 0 / 0.04);
  }
  .icon {
    width: 48px; height: 48px; margin: 0 auto 16px; border-radius: 999px;
    display: grid; place-items: center;
  }
  .icon-success { background: oklch(0.5 0.11 131 / 0.14); color: oklch(0.5 0.11 131); }
  .icon-error { background: oklch(0.52 0.19 15 / 0.12); color: oklch(0.52 0.19 15); }
  h1 { font-size: 1.0625rem; font-weight: 600; letter-spacing: -0.01em; margin: 0 0 6px; }
  .desc { font-size: 0.8125rem; line-height: 1.55; color: oklch(0.5 0.028 263); margin: 0; }
  .detail {
    margin: 14px 0 0; padding: 10px 12px; text-align: left; word-break: break-word;
    border-radius: 0.5rem; border: 1px solid oklch(0.89 0.012 264);
    background: oklch(0.96 0.008 264);
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.6875rem; line-height: 1.5; color: oklch(0.5 0.028 263);
  }
  .timer {
    height: 4px; width: 220px; max-width: 100%; margin: 22px auto 10px;
    border-radius: 999px; overflow: hidden; background: oklch(0.96 0.008 264);
  }
  .timer-fill {
    height: 100%; width: 100%; border-radius: 999px; transform-origin: left;
    animation: shrink ${closeSeconds}s linear forwards;
  }
  .success .timer-fill { background: oklch(0.5 0.11 131); }
  .error .timer-fill { background: oklch(0.52 0.19 15); }
  @keyframes shrink { from { transform: scaleX(1); } to { transform: scaleX(0); } }
  @media (prefers-reduced-motion: reduce) {
    .timer-fill { animation: none; }
  }
  .countdown {
    margin: 0 0 16px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.625rem; text-transform: uppercase; letter-spacing: 0.14em;
    color: oklch(0.5 0.028 263);
  }
  .close {
    appearance: none; cursor: pointer;
    border: 1px solid oklch(0.89 0.012 264); border-radius: 0.5rem;
    background: transparent; color: inherit;
    padding: 7px 16px; font-size: 0.8125rem; font-weight: 500;
    font-family: inherit;
  }
  .close:hover { background: oklch(0.96 0.008 264); }
  @media (prefers-color-scheme: dark) {
    body { background: oklch(0.19 0.022 264); color: oklch(0.9 0.012 263); }
    .card {
      background: oklch(0.225 0.025 264);
      border-color: oklch(0.34 0.03 264);
      box-shadow: 0 1px 2px oklch(0 0 0 / 0.4);
    }
    .icon-success { background: oklch(0.77 0.1 131 / 0.16); color: oklch(0.77 0.1 131); }
    .icon-error { background: oklch(0.66 0.15 15 / 0.16); color: oklch(0.66 0.15 15); }
    .desc, .detail, .countdown { color: oklch(0.68 0.03 263); }
    .detail { border-color: oklch(0.34 0.03 264); background: oklch(0.19 0.022 264); }
    .timer { background: oklch(0.3 0.028 264); }
    .success .timer-fill { background: oklch(0.77 0.1 131); }
    .error .timer-fill { background: oklch(0.66 0.15 15); }
    .close { border-color: oklch(0.34 0.03 264); }
    .close:hover { background: oklch(0.26 0.027 264); }
  }
</style>
</head>
<body>
<main class="card ${kind}" role="status">
  <div class="icon icon-${kind}">${success ? ICON_CHECK : ICON_ALERT}</div>
  <h1>${escapeHtml(title)}</h1>
  <p class="desc">${escapeHtml(description)}</p>
  ${detailBlock}
  <div class="timer" aria-hidden="true"><div class="timer-fill"></div></div>
  <p class="countdown" data-countdown>Closing in ${closeSeconds}s</p>
  <button type="button" class="close" data-close>Close now</button>
</main>
<script>
  (function () {
    var total = ${closeSeconds};
    var left = total;
    var el = document.querySelector("[data-countdown]");
    var timer = setInterval(function () {
      left -= 1;
      if (left <= 0) {
        clearInterval(timer);
        el.textContent = "You can close this tab now";
        window.close();
        return;
      }
      el.textContent = "Closing in " + left + "s";
    }, 1000);
    document.querySelector("[data-close]").addEventListener("click", function () {
      clearInterval(timer);
      window.close();
    });
  })();
</script>
</body>
</html>`;
}

/** Matches the Antigravity IDE binary's ClientMetadata platform enum. */
export function getOAuthPlatformEnum(): number {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === "darwin") return arch === "arm64" ? 2 : 1;
  if (platform === "linux") return arch === "arm64" ? 4 : 3;
  if (platform === "win32") return 5;
  return 0;
}

export function getOAuthClientMetadata(): {
  ideType: number;
  platform: number;
  pluginType: number;
} {
  return { ideType: 9, platform: getOAuthPlatformEnum(), pluginType: 2 };
}

// --- Credential shape carried by adapters ---

export interface AntigravityCredential {
  apiKey: string; // live access token
  refreshToken?: string;
  expiresAt?: string;
  projectId?: string;
  /** Stable per-account key used to seed request ids. */
  accountId?: string;
}

export interface OAuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
  scope?: string;
}

export interface OAuthLoginResult extends OAuthTokens {
  email?: string;
  projectId?: string;
}

// --- Step 1: local callback server + authorize URL ---

export interface CallbackServer {
  server: Server;
  state: string;
  /** Port the server was created for; the actually-bound port comes from startBoundCallbackServer. */
  port: number;
  redirectUri: string;
  /** Resolves with the authorization code, rejects on error/timeout. */
  waitForCode: () => Promise<string>;
  close: () => void;
}

/**
 * Creates (but does not start listening on) the local callback server.
 * Use `startBoundCallbackServer` — or the CLI-only `waitForCallback` — which
 * manage binding and timeouts for you.
 */
export function startCallbackServer(
  port = OAUTH_CALLBACK_PORT,
): CallbackServer {
  const state = randomBytes(16).toString("hex");
  // Buffer the outcome at request time: Google may redirect back before the
  // caller invokes waitForCode(), and an unbuffered deferred would lose it.
  let settled: { code?: string; error?: Error } | null = null;
  let pending: {
    resolve: (code: string) => void;
    reject: (err: Error) => void;
  } | null = null;

  const server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    if (url.pathname !== "/callback") {
      res.writeHead(404, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderCallbackPage("error", "Not found", "Unknown path."));
      return;
    }

    const error = url.searchParams.get("error");
    const code = url.searchParams.get("code");
    const returnedState = url.searchParams.get("state");

    const respond = (
      kind: CallbackPageKind,
      title: string,
      description: string,
      detail?: string,
    ) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(renderCallbackPage(kind, title, description, detail));
    };

    const fail = (err: Error) => {
      if (pending) pending.reject(err);
      else settled ??= { error: err };
    };

    if (error) {
      respond(
        "error",
        "Antigravity login failed",
        "Google returned an error instead of an authorization code. Close this tab and try again.",
        error,
      );
      fail(new Error(`OAuth error: ${error}`));
      return;
    }
    if (!code) {
      respond(
        "error",
        "Missing authorization code",
        "The redirect did not carry an authorization code. Close this tab and restart the login.",
      );
      fail(new Error("No authorization code in callback"));
      return;
    }
    if (returnedState !== state) {
      respond(
        "error",
        "State mismatch",
        "The callback state did not match the login request, so it was rejected. Close this tab and try again.",
      );
      fail(new Error("OAuth state mismatch"));
      return;
    }

    respond(
      "success",
      "Antigravity login successful",
      "kcgrouter received the authorization code and will finish connecting your account. You can close this tab and return to the dashboard.",
    );
    if (pending) pending.resolve(code);
    else settled ??= { code };
  });

  return {
    server,
    state,
    port,
    redirectUri: `http://127.0.0.1:${port}/callback`,
    waitForCode: () => {
      if (settled) {
        return settled.error
          ? Promise.reject(settled.error)
          : Promise.resolve(settled.code as string);
      }
      return new Promise<string>((resolve, reject) => {
        pending = { resolve, reject };
      });
    },
    close: () => server.close(),
  };
}

/**
 * Creates the callback server and binds it to 127.0.0.1 before returning, so
 * Google's redirect actually reaches us (an unbound server yields
 * ERR_CONNECTION_REFUSED in the browser).
 *
 * Prefers the fixed Antigravity callback port, falling back to an ephemeral
 * one when it is taken — Google's loopback rules for installed clients accept
 * any port, and 9router relies on the same behavior with a random port.
 */
export function startBoundCallbackServer(
  preferredPort = OAUTH_CALLBACK_PORT,
): Promise<CallbackServer> {
  const attempt = (port: number, allowFallback: boolean) =>
    new Promise<CallbackServer>((resolve, reject) => {
      const cb = startCallbackServer(port);
      cb.server.once("error", (err: Error & { code?: string }) => {
        cb.server.close();
        if (
          allowFallback &&
          (err.code === "EADDRINUSE" || err.code === "EACCES")
        ) {
          resolve(attempt(0, false));
          return;
        }
        reject(err);
      });
      cb.server.listen(port, "127.0.0.1", () => {
        const address = cb.server.address();
        const boundPort =
          typeof address === "object" && address !== null ? address.port : port;
        resolve({
          ...cb,
          port: boundPort,
          redirectUri: `http://127.0.0.1:${boundPort}/callback`,
        });
      });
    });

  return attempt(preferredPort, true);
}

export function buildAuthUrl(redirectUri: string, state: string): string {
  const params = new URLSearchParams({
    client_id: ANTIGRAVITY_CLIENT_ID,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES.join(" "),
    state,
    access_type: "offline",
    prompt: "consent",
  });
  return `${AUTHORIZE_URL}?${params.toString()}`;
}

/**
 * Binds the callback listener and returns the authorize URL plus a `run()`
 * promise resolving with the authorization code (or rejecting on
 * timeout/error). Convenience wrapper for CLI use; the dashboard flow uses
 * the login-session service instead.
 */
export function waitForCallback(
  port = OAUTH_CALLBACK_PORT,
  timeoutMs = OAUTH_TIMEOUT_MS,
): { authUrl: string; run: () => Promise<string>; close: () => void } {
  const cb = startCallbackServer(port);

  return {
    authUrl: buildAuthUrl(cb.redirectUri, cb.state),
    run: () => {
      return new Promise<string>((resolve, reject) => {
        let settled = false;
        const settle = (fn: () => void) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          fn();
        };

        const timer = setTimeout(() => {
          settle(() => {
            cb.server.close();
            reject(new Error("OAuth login timed out"));
          });
        }, timeoutMs);

        cb.server.once("error", (err) => {
          settle(() =>
            reject(
              new Error(
                `Cannot bind OAuth callback port ${port}: ${err.message}`,
              ),
            ),
          );
        });

        cb.server.listen(port, "127.0.0.1", () => {
          // Listening — the caller should now open authUrl in a browser.
        });

        cb.waitForCode().then(
          (code) =>
            settle(() => {
              cb.server.close();
              resolve(code);
            }),
          (err) =>
            settle(() => {
              cb.server.close();
              reject(err);
            }),
        );
      });
    },
    close: () => cb.server.close(),
  };
}

// --- Step 2: token exchange ---

export async function exchangeCodeForTokens(
  code: string,
  redirectUri: string,
): Promise<OAuthTokens> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: ANTIGRAVITY_CLIENT_ID,
      client_secret: ANTIGRAVITY_CLIENT_SECRET,
      code,
      redirect_uri: redirectUri,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token exchange failed: ${text}`);
  }

  const json = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!json.access_token)
    throw new Error("Token exchange returned no access_token");
  if (!json.refresh_token) {
    throw new Error(
      "Token exchange returned no refresh_token (re-consent required)",
    );
  }

  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token,
    expiresIn: json.expires_in ?? 3600,
    scope: json.scope,
  };
}

// --- Step 3: refresh (no browser needed) ---

export async function refreshAccessToken(
  refreshToken: string,
): Promise<OAuthTokens> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      Accept: "application/json",
    },
    body: new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: refreshToken,
      client_id: ANTIGRAVITY_CLIENT_ID,
      client_secret: ANTIGRAVITY_CLIENT_SECRET,
    }),
  });

  if (!res.ok) {
    const text = await res.text();
    throw new Error(`Token refresh failed: ${text}`);
  }

  const json = (await res.json()) as {
    access_token?: string;
    refresh_token?: string;
    expires_in?: number;
    scope?: string;
  };
  if (!json.access_token)
    throw new Error("Token refresh returned no access_token");

  return {
    accessToken: json.access_token,
    // Google does not rotate the refresh token on grant_type=refresh_token.
    refreshToken: json.refresh_token || refreshToken,
    expiresIn: json.expires_in ?? 3600,
    scope: json.scope,
  };
}

// --- Step 4: post-exchange onboarding (projectId resolution) ---

const ONBOARD_ATTEMPTS = 5;
const ONBOARD_POLL_MS = 2_000;
const PROJECT_CALL_TIMEOUT_MS = 15_000;

/** Cloud Code returns the project as a plain id or as `{ id }`. */
export function extractProjectId(project: unknown): string | undefined {
  const id =
    project && typeof project === "object"
      ? (project as { id?: unknown }).id
      : project;
  return (typeof id === "string" && id.trim()) || undefined;
}

interface CodeAssistInfo {
  cloudaicompanionProject?: unknown;
  paidTier?: { id?: string };
  currentTier?: { id?: string };
  allowedTiers?: { isDefault?: boolean; id?: string }[];
}

interface OnboardOperation {
  done?: boolean;
  response?: { cloudaicompanionProject?: unknown };
}

/**
 * Finds the account's Cloud Code project, onboarding the account when it has
 * none yet. Best effort: undefined when Google gives no project, on any error,
 * and when `signal` ends the search early.
 */
export async function resolveProjectId(
  accessToken: string,
  signal?: AbortSignal,
): Promise<string | undefined> {
  const post = async <T>(url: string, body: unknown): Promise<T | null> => {
    const timeout = AbortSignal.timeout(PROJECT_CALL_TIMEOUT_MS);
    const res = await fetch(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${accessToken}`,
        "Content-Type": "application/json",
        "User-Agent": ANTIGRAVITY_USER_AGENT,
        "x-request-source": "local",
      },
      body: JSON.stringify(body),
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    return res.ok ? ((await res.json()) as T) : null;
  };
  const metadata = getOAuthClientMetadata();
  const load = () => post<CodeAssistInfo>(LOAD_CODE_ASSIST_URL, { metadata });

  try {
    const info = await load();
    if (!info) return undefined;
    const existing = extractProjectId(info.cloudaicompanionProject);
    if (existing) return existing;

    const tierId =
      info.paidTier?.id ||
      info.currentTier?.id ||
      info.allowedTiers?.find((t) => t.isDefault)?.id ||
      "legacy-tier";

    // onboardUser is a long-running operation: the same request is repeated
    // for as long as Google answers `done: false`.
    for (let attempt = 1; attempt <= ONBOARD_ATTEMPTS; attempt++) {
      const operation = await post<OnboardOperation>(ONBOARD_USER_URL, {
        tier_id: tierId,
        metadata,
      });
      if (operation?.done !== false) {
        const created = extractProjectId(
          operation?.response?.cloudaicompanionProject,
        );
        if (created) return created;
        break;
      }
      if (attempt < ONBOARD_ATTEMPTS)
        await sleep(ONBOARD_POLL_MS, null, { signal });
    }

    return extractProjectId((await load())?.cloudaicompanionProject);
  } catch {
    return undefined;
  }
}

export async function retrieveUserInfo(
  accessToken: string,
): Promise<{ email?: string; projectId?: string }> {
  // Fetch user info (best effort)
  let email: string | undefined;
  try {
    const res = await fetch(`${USER_INFO_URL}?alt=json`, {
      headers: { Authorization: `Bearer ${accessToken}` },
    });
    if (res.ok) {
      const json = (await res.json()) as { email?: string };
      email = json.email;
    }
  } catch {
    // non-fatal
  }

  return { email, projectId: await resolveProjectId(accessToken) };
}
