/**
 * Kiro usage extraction helpers.
 *
 * Real token counts arrive only in `metricsEvent`, `usageEvent` or the `usage`
 * object of a `metadataEvent`. `meteringEvent` carries **credits** (`usage` +
 * `unit`), not tokens. Live traffic often has no token data at all; usage is
 * then estimated from `contextUsagePercentage` and the emitted characters.
 */

export interface KiroTokenUsage {
  inputTokens: number;
  outputTokens: number;
}

export interface KiroMetering {
  credits: number;
  unit: string;
}

function toNumber(value: unknown): number | undefined {
  if (value == null) return undefined;
  const n = typeof value === "number" ? value : Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Reads real token counts from a usage-carrying frame, tolerating nested
 * payloads and snake_case variants. Returns null when the frame carries no
 * token data, so callers can distinguish "no data" from "zero tokens".
 */
export function parseKiroTokenUsage(
  eventType: string,
  payload: Record<string, unknown> | null | undefined,
): KiroTokenUsage | null {
  if (!payload) return null;

  let raw: Record<string, unknown> | undefined;
  if (eventType === "metricsEvent") {
    raw = (payload.metricsEvent as Record<string, unknown>) ?? payload;
  } else if (eventType === "usageEvent") {
    raw = (payload.usageEvent as Record<string, unknown>) ?? payload;
  } else if (eventType === "metadataEvent") {
    const nested = payload.metadataEvent as Record<string, unknown> | undefined;
    raw = (payload.usage ?? nested?.usage) as typeof raw;
  }
  if (!raw) return null;

  const inputTokens =
    toNumber(raw.inputTokens) ??
    toNumber(raw.input_token_count) ??
    toNumber(raw.prompt_tokens) ??
    0;
  const outputTokens =
    toNumber(raw.outputTokens) ??
    toNumber(raw.output_token_count) ??
    toNumber(raw.completion_tokens) ??
    0;

  if (inputTokens === 0 && outputTokens === 0) return null;
  return { inputTokens, outputTokens };
}

/**
 * Reads credit metering from a `meteringEvent` frame. Kiro meters turns in
 * credits (`usage` + `unit`), not tokens — callers should log this for
 * diagnostics and never treat it as a token count.
 */
export function parseKiroMetering(
  payload: Record<string, unknown> | null | undefined,
): KiroMetering | null {
  if (!payload) return null;
  const metering =
    (payload.meteringEvent as Record<string, unknown>) ?? payload;
  const credits = toNumber(metering.usage);
  if (credits === undefined) return null;
  return {
    credits,
    unit: typeof metering.unit === "string" ? metering.unit : "credit",
  };
}

/**
 * Estimates input/output tokens when Kiro sent no token data. The percentage
 * covers the whole context including the answer, so the output (≈4 chars per
 * token) is subtracted from it to get the input.
 */
export function estimateKiroUsage(
  contextUsagePercentage: number,
  outputChars: number,
  contextWindow: number,
): KiroTokenUsage {
  const outputTokens =
    outputChars > 0 ? Math.max(1, Math.floor(outputChars / 4)) : 0;
  const totalTokens = Math.floor(
    (contextUsagePercentage * contextWindow) / 100,
  );
  return { inputTokens: Math.max(0, totalTokens - outputTokens), outputTokens };
}
