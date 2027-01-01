import type { ProviderConfig } from "../types";

/**
 * Version of the Antigravity backend client ("hub") this transport speaks as.
 * Google refuses new models, or answers with an "unsupported version" text, when
 * it is too old. `cl` is the build changelist of that version: bump both
 * together, or drop `cl` when it is unknown.
 */
export const ANTIGRAVITY_CLIENT_VERSION = "2.41.0";
export const ANTIGRAVITY_USER_AGENT = `antigravity/hub/${ANTIGRAVITY_CLIENT_VERSION} (aidev_client; os_type=darwin; arch=arm64; cl=1044351596)`;

/**
 * Antigravity talks to Google's Cloud Code IDE endpoint — the same backend the
 * Antigravity IDE uses. Requests are Gemini-shaped bodies wrapped in an
 * Antigravity envelope ({project, model, userAgent, requestType, requestId,
 * request}) and authenticated with a Google OAuth access token.
 */
export const antigravityConfig: ProviderConfig = {
  transport: "antigravity",
  baseUrl: "https://daily-cloudcode-pa.googleapis.com",
  authType: "oauth",
  authHeader: "Authorization",
  defaultHeaders: {
    "Content-Type": "application/json",
    "User-Agent": ANTIGRAVITY_USER_AGENT,
  },
};
