# Changelog

All notable changes to kcgrouter are documented in this file.

## [Unreleased]

### Upgrade notes

- Command Code now uses the vendor's Provider API. Keys on the Go plan stop
  working here: the vendor answers `403 upgrade_required` for API access on that
  plan.
- MiMo V2.5/V2 models are replaced by `mimo-v2.6-pro` and `mimo-v2.6-flash`.
  Combos, enabled models, and API key scopes are migrated. CLI tool config files
  are not, so pick and apply the model again there.
- Requests to `api.anthropic.com` always use prompt caching. Cost estimates still
  count cache reads at the full input rate.
- On `api.openai.com`, requests with tools run without reasoning on GPT-5.4 to 5.6
  and GPT-6 Sol/Luna, because Chat Completions requires it.
- A 402 from an upstream now cools the account down for 5 minutes.
- Earlier versions could delete connections, models, combo members, and usage
  while applying migrations 3, 7, 13, or 23. This is fixed for future upgrades;
  data that is already gone cannot be recovered.

### Added

- Tool choice, stop sequences, reasoning effort, prompt cache usage, refusals, and
  reasoning history are carried between the OpenAI and Anthropic formats, as far
  as each provider supports them.
- Images reach OpenAI-compatible, Anthropic, Gemini, Antigravity, Qoder, Kiro
  (Claude and Kimi K3), and Command Code models, including images in tool results.
- Tool calling on the Gemini transport.
- Current model catalogs for every provider, and "Fetch from provider" for Command
  Code, which needs no connection.
- Quota page: Kiro bonus credits, Qoder add-on credits, Antigravity 5-hour windows,
  Command Code plan names, and the reason when a provider returns no quota.
- CLI tools: context limits for Claude Code, OpenCode, and Pi; `opencode.jsonc` and
  the config directory variables of OpenCode and Pi are honored.

- **Provider retry/failover/cooldown** (`docs/retry.md`):
  - `fetchWithRetry` — transparent retries per HTTP status code
    (`502` 3× @ 3s, `503` 3× @ 2s, `504` 2× @ 3s, `429` no retry), with
    network errors/timeouts mapped to the 502 rule and caller-abort
    propagation. Used by all 7 provider adapters.
  - Prefix-route account failover — a failed account is marked and the next
    available one is tried (404 when no accounts, 503 when all are cooling
    down, 502 when all attempts failed).
  - Account cooldown with exponential backoff (`provider_accounts.cooldown_until`
    + `backoff_level`, migration 015) — rate limits 1s→2s→4s… capped at 4 min,
    server errors 10 s, auth 5 min. Cooldown expired = account reused
    automatically (self-healing).
- **Retry observability**:
  - `request_logs.retries` column (migration 016) and a `RETRIED N×` badge in
    the Logs page.
  - `RetryMeta` / `ProviderError` carry status, `Retry-After`, and retry count
    end-to-end; `classifyError` uses the real status code.
  - SSE events `account:cooldown` / `account:recovered` with live log
    announcements; live cooldown countdown in connection rows.
- **Retry-After sync** — an upstream `Retry-After` hint floors the account
  cooldown, so a rate-limited account isn't picked again before the upstream
  asked us to wait.
- **Retry jitter** — ±25% jitter on retry delays to avoid thundering herds;
  `Retry-After`-driven delays are capped at 10 s in-request but the raw hint
  still reaches the account cooldown.
- **Per-provider retry policy UI** — `providers.retry_config` (migration 017)
  with a retry policy editor on the provider detail page; blank rules fall
  back to the global defaults.
- **Dashboard resilience metrics** — `GET /api/dashboard/stats` and new
  dashboard metrics (Retries, Cooling Down) plus a live cooldown chip in the
  provider connection table and retry badges in the packet/usage activity logs.

### Changed

- Command Code moved from the CLI endpoint to `/provider/v1`, and Kiro to
  `q.us-east-1.amazonaws.com`. Stored Kiro URLs that were never edited are migrated.
- Current client versions for Kiro and Antigravity.
- Connection tests probe current models. Qoder is tested without spending credits,
  and Command Code shows the vendor's reason instead of a wrong "Invalid API key".
- Non-streaming requests may take 10 minutes and are not replayed after a timeout.
- Adapter interface (`send`/`sendStream`) accepts an optional fifth `opts`
  argument to forward the provider's retry policy.
- `request:complete` SSE events now include `retries`.

### Fixed

- Streams could hang when one upstream read held no complete event.
- Upstream errors inside a 200 stream were recorded as successes. They now fail
  over when nothing was sent yet, and reach the client otherwise.
- Requests an upstream rejects as invalid no longer put the account into cooldown,
  also when testing a model or connection, and return the upstream's status.
- System prompts and tool results sent as Anthropic block arrays were lost, and so
  were parallel tool results.
- Google API keys are no longer part of request URLs, and thought signatures are no
  longer stored under the access token.
- Testing a model on an Antigravity connection works after its token expired.
- Kiro quota: reset dates showed 1970, and EU keys were queried in the wrong region.
- Migrations that rebuild a table no longer cascade into connections and usage.
- Encryption-mismatch surface: pre-existing `QuotaCard.tsx` TypeScript error.
- Qoder error messages no longer double-prefix the provider name.

---

## [0.8.3]

Baseline release (project setup, providers, combos, quota, dashboard).
