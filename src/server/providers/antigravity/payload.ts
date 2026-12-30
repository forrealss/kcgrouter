/**
 * Builds the Antigravity wire payload from a CanonicalRequest.
 *
 * Antigravity (Google Cloud Code `v1internal`) accepts Gemini-shaped requests
 * wrapped in an IDE envelope:
 *
 *   {
 *     project: "<projectId>",
 *     model: "<upstream model id>",
 *     userAgent: "antigravity",
 *     requestType: "agent",
 *     requestId: "agent/<conversation>/<ts>/<trajectory>/<step>",
 *     request: { contents, systemInstruction, generationConfig, tools, ... }
 *   }
 */
import { createHash } from "node:crypto";
import {
  buildGeminiRequest,
  buildGenerationConfig,
  functionCallingConfig,
  type GeminiContext,
  isGemini4,
} from "../gemini/shared";
import { conversationId } from "../helpers";
import type { CanonicalRequest } from "../types";
import { antigravityModels } from "./models";

/** For models that are not in the catalog. */
export const DEFAULT_MAX_OUTPUT_TOKENS = 64_000;

/**
 * Thinking counts against maxOutputTokens, so a small client limit would leave
 * no room for the answer. Smallest limit sent per tier (9router's values).
 */
const THINKING_OUTPUT_FLOOR: Record<string, number> = {
  low: 8_192,
  medium: 16_384,
  high: 65_535,
  xhigh: 65_535,
};

/** These answer 400 to a forced tool choice and to custom sampling values. */
const CLAUDE_5_5 =
  /(?:^|[/.])claude-(?:(?:opus|sonnet)-5[-.][56]|fable-5[-.][12]|mythos-5[-.]1)(?!\d)/i;

/**
 * Deterministic UUIDv5-style id seeded from a string, so retries of the same
 * conversation reuse the same conversation/trajectory ids (matches 9router's
 * uuidFromSeed).
 */
function uuidFromSeed(seed: string): string {
  const bytes = Array.from(
    createHash("sha256").update(seed).digest().subarray(0, 16),
  );
  // Set the UUID version (5) and variant bits, matching 9router's uuidFromSeed.
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x50;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = Buffer.from(bytes).toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/**
 * IDE-style request id: agent/<conversation>/<ts>/<trajectory>/<step>.
 * Conversation and trajectory are derived from the model + a stable
 * conversation key so its turns look like one agent session upstream.
 */
export function buildRequestId(
  conversationKey: string,
  model: string,
  contentCount: number,
): string {
  const conversation = uuidFromSeed(
    `antigravity:conversation:${conversationKey}`,
  );
  const trajectory = uuidFromSeed(
    `antigravity:trajectory:${conversationKey}:${model}`,
  );
  const step = Math.max(1, contentCount * 2 - 1);
  return `agent/${conversation}/${Date.now()}/${trajectory}/${step}`;
}

/** Cloud Code keys its prompt cache on this: a negative int64 as text. */
function buildSessionId(conversationKey: string): string {
  const n = createHash("sha256")
    .update(conversationKey)
    .digest()
    .readBigUInt64BE(0);
  return `-${n & 0x7fffffffffffffffn}`;
}

/** `model` is the requested id, `ctx.model` the id it is sent as. */
export function buildAntigravityPayload(
  req: CanonicalRequest,
  model: string,
  ctx: GeminiContext,
  projectId: string,
): Record<string, unknown> {
  const { contents, ...rest } = buildGeminiRequest(req, ctx);
  const conversationKey = conversationId(req, ctx.accountId);
  const isClaude55 = CLAUDE_5_5.test(ctx.model);

  const cap =
    antigravityModels.find((m) => m.id === model)?.maxOutputTokens ??
    DEFAULT_MAX_OUTPUT_TOKENS;
  const generationConfig = buildGenerationConfig(req, {
    maxOutputTokens: cap,
    sampling: !isGemini4(ctx.model) && !isClaude55,
  });

  // Several tiers share one upstream model, so the tier has to be sent too.
  const tier =
    ctx.model !== "gemini-pro-agent" &&
    /^gemini-.*-(low|medium|high|xhigh)$/.exec(model)?.[1];
  if (tier) {
    generationConfig.thinkingConfig = {
      thinkingLevel: tier,
      includeThoughts: true,
    };
    const limit = generationConfig.maxOutputTokens;
    if (typeof limit === "number") {
      const floor = Math.min(THINKING_OUTPUT_FLOOR[tier] ?? 0, cap);
      generationConfig.maxOutputTokens = Math.max(limit, floor);
    }
  }

  const request: Record<string, unknown> = {
    contents,
    sessionId: buildSessionId(conversationKey),
    ...rest,
  };
  if (Object.keys(generationConfig).length > 0) {
    request.generationConfig = generationConfig;
  }

  if (request.tools) {
    const requested = functionCallingConfig(req, ctx);
    // The Claude models here think, and then refuse a forced tool choice.
    const honored =
      ctx.model.startsWith("claude-") && requested?.mode !== "NONE"
        ? null
        : requested;
    // VALIDATED mode asks the backend to validate tool calls server-side.
    if (honored || !isClaude55) {
      request.toolConfig = {
        functionCallingConfig: honored ?? { mode: "VALIDATED" },
      };
    }
  }

  return {
    project: projectId,
    model: ctx.model,
    userAgent: "antigravity",
    requestType: "agent",
    requestId: buildRequestId(conversationKey, ctx.model, contents.length),
    request,
  };
}
