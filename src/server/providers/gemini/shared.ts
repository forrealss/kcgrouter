/**
 * What the two Google transports have in common: the official Gemini API
 * (`gemini`) and Cloud Code (`antigravity`) take the same `contents`, tool and
 * system shapes and answer with the same candidates. Each adapter adds its own
 * envelope, limits and thinking settings.
 */
import { createHash, randomUUID } from "node:crypto";
import { get, query, run } from "../../../db/client";
import {
  cleanJSONSchemaForAntigravity,
  defaultParameterSchema,
} from "../antigravity/schema";
import {
  createSSEStream,
  extractSystemText,
  parseDataUrl,
  parseToolArguments,
} from "../helpers";
import { inBandError, ProviderError } from "../retry";
import type {
  AdapterCredential,
  CanonicalContentPart,
  CanonicalFinishReason,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  CanonicalUsage,
} from "../types";

// --- Model families ---

/** Gemini 4 and Helium: no sampling parameters, tool results last in a turn. */
export function isGemini4(model: string): boolean {
  return /^gemini-(4|helium)(-|$)/.test(model);
}

/** Models that validate thought signatures and take a `thinkingLevel`. */
export function isGemini3OrLater(model: string): boolean {
  return /(?:^|\/)gemini-(?:3|4|helium)(?:$|[-.(])/i.test(model);
}

// --- Tool names ---

/** Gemini requires [a-zA-Z_][a-zA-Z0-9_.:\-]{0,63} for tool names. */
export function sanitizeFunctionName(name: string): string {
  if (!name) return "_unknown";
  let s = name.replace(/[^a-zA-Z0-9_.:-]/g, "_");
  if (!/^[a-zA-Z_]/.test(s)) s = `_${s}`;
  return s.substring(0, 64) || "_unknown";
}

export interface ToolNames {
  toWire(name: string): string;
  /** The client's own name for a wire name; unknown names pass through. */
  toClient(wireName: string): string;
}

/** Two-way map, so names that collide once sanitized stay distinct tools. */
function createToolNames(req: CanonicalRequest): ToolNames {
  const wireNames = new Map<string, string>();
  const clientNames = new Map<string, string>();

  const toWire = (name: string): string => {
    const known = wireNames.get(name);
    if (known) return known;

    const base = sanitizeFunctionName(name);
    let wire = base;
    for (let n = 2; clientNames.has(wire); n++) {
      const suffix = `_${n}`;
      wire = base.slice(0, 64 - suffix.length) + suffix;
    }
    wireNames.set(name, wire);
    clientNames.set(wire, name);
    return wire;
  };

  for (const tool of req.tools ?? []) toWire(tool.name);
  return { toWire, toClient: (wire) => clientNames.get(wire) ?? wire };
}

// --- Per-request context ---

export interface GeminiContext {
  providerName: string;
  /** Model id as sent upstream. */
  model: string;
  accountId?: string;
  /** Signatures are only valid for the account and model that issued them. */
  signatureScope: string;
  toolNames: ToolNames;
}

export function createGeminiContext(
  providerName: string,
  req: CanonicalRequest,
  credential: AdapterCredential,
  model: string,
): GeminiContext {
  // The scope is persisted in plaintext, so it must never hold the credential.
  const account =
    credential.accountId ??
    createHash("sha256").update(credential.apiKey).digest("hex");
  return {
    providerName,
    model,
    accountId: credential.accountId,
    signatureScope: `${account}:${model}`,
    toolNames: createToolNames(req),
  };
}

// --- Request ---

export interface GeminiContent {
  role: "user" | "model";
  parts: Record<string, unknown>[];
}

const IMAGE_MIME_TYPES: Record<string, string> = {
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  bmp: "image/bmp",
};

function imagePart(image: string): Record<string, unknown> | null {
  const inline = parseDataUrl(image);
  if (inline) {
    return { inlineData: { mimeType: inline.mediaType, data: inline.data } };
  }
  if (!/^https?:\/\//i.test(image)) return null;
  // Google rejects a wildcard type, so guess it from the path.
  const extension = /\.(\w+)$/.exec(image.split(/[?#]/)[0] ?? "")?.[1];
  const mimeType =
    IMAGE_MIME_TYPES[extension?.toLowerCase() ?? ""] ?? "image/png";
  return { fileData: { fileUri: image, mimeType } };
}

/**
 * Google's documented marker for tool calls the API did not issue itself, such
 * as history imported from another model.
 */
export const IMPORTED_HISTORY_SIGNATURE = "skip_thought_signature_validator";

function importedHistorySignature(model: string): string | undefined {
  return model === "gemini-pro-agent" || isGemini3OrLater(model)
    ? IMPORTED_HISTORY_SIGNATURE
    : undefined;
}

function buildContents(
  req: CanonicalRequest,
  ctx: GeminiContext,
): GeminiContent[] {
  const contents: GeminiContent[] = [];
  const { toWire } = ctx.toolNames;

  // Google rejects a functionCall id that repeats anywhere in the history,
  // while clients may reuse ids across turns. Repeats get a suffix, and each
  // result is paired with the oldest unanswered call that had its id.
  const usedIds = new Set<string>();
  const openCalls = new Map<string, WireCall[]>();
  const uniqueId = (id: string): string => {
    let unique = id;
    for (let n = 2; usedIds.has(unique); n++) unique = `${id}-${n}`;
    usedIds.add(unique);
    return unique;
  };

  for (const m of req.messages) {
    if (m.role === "system") continue;
    const role = m.role === "assistant" ? "model" : "user";

    // Google rejects adjacent turns of the same role, so extend the last one.
    const last = contents.at(-1);
    const parts = last?.role === role ? last.parts : [];
    const callsInMessage = new Set<string>();

    for (const part of m.content) {
      if (part.type === "text") {
        if (part.text) parts.push({ text: part.text });
      } else if (part.type === "image") {
        const image = imagePart(part.image);
        if (image) parts.push(image);
      } else if (part.type === "tool_call") {
        const call = { id: uniqueId(part.id), name: toWire(part.name) };
        const siblings = callsInMessage.has(part.id)
          ? (openCalls.get(part.id) ?? [])
          : [];
        openCalls.set(part.id, [...siblings, call]);
        callsInMessage.add(part.id);

        const args = parseToolArguments(part.arguments);
        const isFirstCall = !parts.some((p) => p.functionCall);
        const thoughtSignature =
          part.thoughtSignature ||
          getThoughtSignature(part.id, ctx.signatureScope) ||
          (isFirstCall ? importedHistorySignature(ctx.model) : undefined);
        parts.push({
          functionCall: {
            ...call,
            args:
              args && typeof args === "object" && !Array.isArray(args)
                ? args
                : {},
          },
          // A sibling of functionCall, not nested inside it.
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
      } else if (part.type === "tool_result") {
        const open = openCalls.get(part.toolCallId);
        const call = open && open.length > 1 ? open.shift() : open?.[0];
        parts.push(
          toolResponse(
            call ?? { id: part.toolCallId, name: "tool" },
            part.content,
          ),
        );
      }
    }

    if (last?.role !== role && parts.length > 0) contents.push({ role, parts });
  }

  pairToolCalls(contents);
  return normalizeTurns(contents, ctx.model);
}

interface WireCall {
  id: string;
  name: string;
}

function callsIn(turn: GeminiContent | undefined): WireCall[] {
  return (turn?.parts ?? []).flatMap((p) =>
    p.functionCall ? [p.functionCall as WireCall] : [],
  );
}

function toolResponse({ id, name }: WireCall, result: string) {
  return { functionResponse: { id, name, response: { result } } };
}

/**
 * A call must be answered in the next turn, and a result needs its call there.
 * Interrupted or trimmed history breaks both: the missing result is filled in,
 * and the orphaned one becomes text. normalizeTurns handles a trailing call.
 */
function pairToolCalls(contents: GeminiContent[]): void {
  contents.forEach((turn, i) => {
    if (turn.role !== "user") return;
    const open = new Map(callsIn(contents[i - 1]).map((c) => [c.id, c]));
    const parts = turn.parts.map((part) => {
      const answer = part.functionResponse as
        | { id: string; response: { result: string } }
        | undefined;
      if (!answer || open.delete(answer.id)) return part;
      return {
        text: `[Tool Result (${answer.id})]\n${answer.response.result}`,
      };
    });
    const missing = [...open.values()].map((c) =>
      toolResponse(c, "(no output)"),
    );
    turn.parts = [...missing, ...parts];
  });
}

/** Google wants a conversation to start and end with a user turn. */
function normalizeTurns(
  contents: GeminiContent[],
  model: string,
): GeminiContent[] {
  if (contents[0]?.role === "model") {
    contents.unshift({ role: "user", parts: [{ text: "..." }] });
  }

  const last = contents.at(-1);
  if (last?.role === "model") {
    const responses = callsIn(last).map((c) => toolResponse(c, "Continue."));
    contents.push({
      role: "user",
      parts: responses.length > 0 ? responses : [{ text: "Continue." }],
    });
  }

  // Gemini 4 rejects a turn whose last part is not a tool result; Claude wants
  // the results directly after its calls.
  const resultsLast = isGemini4(model);
  if (resultsLast || model.startsWith("claude-")) {
    for (const turn of contents) {
      const results = turn.parts.filter((p) => p.functionResponse);
      const rest = turn.parts.filter((p) => !p.functionResponse);
      turn.parts = resultsLast ? [...rest, ...results] : [...results, ...rest];
    }
  }
  return contents;
}

function buildTools(
  req: CanonicalRequest,
  ctx: GeminiContext,
): Record<string, unknown>[] {
  const declarations = new Map<string, Record<string, unknown>>();
  for (const tool of req.tools ?? []) {
    const name = ctx.toolNames.toWire(tool.name);
    if (declarations.has(name)) continue;
    declarations.set(name, {
      name,
      description: tool.description,
      // Google rejects empty/missing parameters, so give it a no-op schema.
      parameters: tool.parameters
        ? cleanJSONSchemaForAntigravity(tool.parameters)
        : defaultParameterSchema(),
    });
  }
  return [...declarations.values()];
}

/** The fields both transports send unchanged. */
export function buildGeminiRequest(
  req: CanonicalRequest,
  ctx: GeminiContext,
): Record<string, unknown> & { contents: GeminiContent[] } {
  const contents = buildContents(req, ctx);
  const request: Record<string, unknown> & { contents: GeminiContent[] } = {
    contents,
  };

  // One part for the whole prompt: empty system parts are rejected.
  const system = extractSystemText(req);
  if (system?.trim()) {
    const content: GeminiContent = { role: "user", parts: [{ text: system }] };
    // Contents must not be empty, so a lone system prompt becomes the user turn.
    if (contents.length === 0) contents.push(content);
    else request.systemInstruction = content;
  }

  const functionDeclarations = buildTools(req, ctx);
  if (functionDeclarations.length > 0) {
    request.tools = [{ functionDeclarations }];
  }
  return request;
}

export function buildGenerationConfig(
  req: CanonicalRequest,
  opts: { maxOutputTokens: number; sampling: boolean },
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  if (req.maxTokens != null && req.maxTokens > 0) {
    config.maxOutputTokens = Math.min(req.maxTokens, opts.maxOutputTokens);
  }
  if (opts.sampling && req.temperature != null) {
    config.temperature = req.temperature;
  }
  // Google accepts at most five.
  if (req.stop) config.stopSequences = req.stop.slice(0, 5);
  return config;
}

/** Null when the client left the choice to the model. */
export function functionCallingConfig(
  req: CanonicalRequest,
  ctx: GeminiContext,
): { mode: string; allowedFunctionNames?: string[] } | null {
  const choice = req.toolChoice;
  if (!choice || choice === "auto") return null;
  if (choice === "none") return { mode: "NONE" };
  if (choice === "required") return { mode: "ANY" };
  return {
    mode: "ANY",
    allowedFunctionNames: [ctx.toolNames.toWire(choice.name)],
  };
}

// --- Response ---

interface GeminiUsage {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  thoughtsTokenCount?: number;
  totalTokenCount?: number;
  cachedContentTokenCount?: number;
}

export interface GeminiResponse {
  candidates?: {
    content?: {
      parts?: {
        text?: string;
        thought?: boolean;
        thoughtSignature?: string;
        functionCall?: { id?: string; name?: string; args?: unknown };
      }[];
    };
    finishReason?: string;
  }[];
  promptFeedback?: { blockReason?: string };
  usageMetadata?: GeminiUsage;
  error?: unknown;
}

const FINISH_REASONS: Record<string, CanonicalFinishReason> = {
  STOP: "stop",
  MAX_TOKENS: "length",
  // Gemini 4 hit its per-request output limit and has more to say.
  CONTINUATION: "length",
  SAFETY: "content_filter",
  RECITATION: "content_filter",
  BLOCKLIST: "content_filter",
  PROHIBITED_CONTENT: "content_filter",
  SPII: "content_filter",
  TOO_MANY_TOOL_CALLS: "error",
  LANGUAGE: "error",
};

/** The model produced no usable answer. */
const FAILED_FINISH_REASONS = new Set([
  "MALFORMED_FUNCTION_CALL",
  "UNEXPECTED_TOOL_CALL",
  "MALFORMED_RESPONSE",
  "MISSING_THOUGHT_SIGNATURE",
]);

function toUsage(meta: GeminiUsage): CanonicalUsage {
  const input = meta.promptTokenCount ?? 0;
  const thoughts = meta.thoughtsTokenCount ?? 0;
  const candidates =
    meta.candidatesTokenCount ||
    Math.max(0, (meta.totalTokenCount ?? 0) - input - thoughts);
  return {
    inputTokens: input,
    outputTokens: candidates + thoughts,
    ...(meta.cachedContentTokenCount
      ? { cacheReadTokens: meta.cachedContentTokenCount }
      : {}),
  };
}

/**
 * Reads the bodies of one answer: a single one, or every event of a stream.
 * Google reports STOP for tool calls too, possibly in a later event, and may
 * leave counters out of later usage snapshots, so the reader is stateful.
 */
function createResponseReader(ctx: GeminiContext) {
  let usageSoFar: GeminiUsage = {};
  let calledTool = false;
  const seenCallIds = new Set<string>();

  return (
    data: GeminiResponse,
  ): {
    parts: CanonicalContentPart[];
    finishReason?: CanonicalFinishReason;
    usage?: CanonicalUsage;
  } => {
    if (data.error) throw inBandError(ctx.providerName, data.error);

    const candidate = data.candidates?.[0];
    const parts: CanonicalContentPart[] = [];

    for (const p of candidate?.content?.parts ?? []) {
      if (p.thought) {
        if (p.text) parts.push({ type: "reasoning", text: p.text });
        continue;
      }
      if (p.text) parts.push({ type: "text", text: p.text });
      if (p.functionCall?.name) {
        // A call sent again under the same id would corrupt its arguments.
        if (seenCallIds.has(p.functionCall.id ?? "")) continue;
        if (p.functionCall.id) seenCallIds.add(p.functionCall.id);
        calledTool = true;
        const id = p.functionCall.id || `fc_${randomUUID()}`;
        const { thoughtSignature } = p;
        if (thoughtSignature) {
          storeThoughtSignature(id, thoughtSignature, ctx.signatureScope);
        }
        parts.push({
          type: "tool_call",
          id,
          name: ctx.toolNames.toClient(p.functionCall.name),
          arguments: p.functionCall.args ?? {},
          ...(thoughtSignature ? { thoughtSignature } : {}),
        });
      }
    }

    let finishReason: CanonicalFinishReason | undefined;
    const reason = candidate?.finishReason;
    if (reason) {
      if (FAILED_FINISH_REASONS.has(reason)) {
        // Not the account's fault: "request" fails over without a cooldown.
        throw new ProviderError(
          ctx.providerName,
          502,
          `the model stopped with ${reason}`,
          null,
          0,
          "request",
        );
      }
      finishReason = FINISH_REASONS[reason] ?? "stop";
      if (finishReason === "stop" && calledTool) finishReason = "tool_call";
    } else if (!candidate && data.promptFeedback?.blockReason) {
      finishReason = "content_filter";
    }

    if (!data.usageMetadata) return { parts, finishReason };
    usageSoFar = { ...usageSoFar, ...data.usageMetadata };
    return { parts, finishReason, usage: toUsage(usageSoFar) };
  };
}

export function parseGeminiResponse(
  data: GeminiResponse,
  ctx: GeminiContext,
): CanonicalResponse {
  const { parts, finishReason, usage } = createResponseReader(ctx)(data);
  return {
    message: { role: "assistant", content: parts },
    usage: usage ?? { inputTokens: 0, outputTokens: 0 },
    finishReason: finishReason ?? "stop",
  };
}

/** `unwrap` turns one SSE event into a Gemini body. */
export function createGeminiStream(
  res: Response,
  ctx: GeminiContext,
  unwrap: (event: Record<string, unknown>) => GeminiResponse = (event) => event,
): ReadableStream<CanonicalStreamChunk> {
  const read = createResponseReader(ctx);

  return createSSEStream(res, (event, controller) => {
    const { parts, finishReason, usage } = read(unwrap(event));

    for (const part of parts) {
      if (part.type === "text") {
        controller.enqueue({ delta: part.text });
      } else if (part.type === "reasoning") {
        controller.enqueue({ reasoning: part.text });
      } else if (part.type === "tool_call") {
        const { id: toolCallId, name: toolName, thoughtSignature } = part;
        controller.enqueue({
          toolCallStart: {
            toolCallId,
            toolName,
            ...(thoughtSignature ? { thoughtSignature } : {}),
          },
        });
        controller.enqueue({
          toolCallDelta: {
            toolCallId,
            arguments: JSON.stringify(part.arguments),
          },
        });
      }
    }

    if (finishReason) controller.enqueue({ finishReason });
    if (usage) controller.enqueue({ usage });
  });
}

// --- Thought signatures ---
//
// Gemini 3 and later want the thoughtSignature of a tool call back when its
// result is sent. OpenAI and Anthropic clients do not know the field, so keep
// the signatures here: in memory, with SQLite behind it to survive restarts.

const MEMORY_TTL_MS = 60 * 60 * 1000;
const PERSISTED_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_SIGNATURES = 2_000;
const MAX_PERSISTED_SIGNATURES = 10_000;
const SIGNATURE_TABLE = "gemini_thought_signatures";

const signatures = new Map<string, { signature: string; expiresAt: number }>();
let persistedPruneCounter = 0;

function prune(): void {
  const now = Date.now();
  for (const [key, entry] of signatures) {
    if (entry.expiresAt <= now) signatures.delete(key);
  }
  while (signatures.size > MAX_SIGNATURES) {
    const oldest = signatures.keys().next().value;
    if (!oldest) break;
    signatures.delete(oldest);
  }
}

/** SQLite is durable across daemon restarts; database failures must not break chat. */
function persist(key: string, signature: string, now: number): void {
  try {
    run(
      `INSERT OR REPLACE INTO ${SIGNATURE_TABLE}
       (key, signature, created_at, expires_at) VALUES (?, ?, ?, ?)`,
      key,
      signature,
      now,
      now + PERSISTED_TTL_MS,
    );
  } catch {
    // The migration may not have run yet in an isolated unit test/import.
  }
}

function prunePersisted(): void {
  try {
    const now = Date.now();
    run(`DELETE FROM ${SIGNATURE_TABLE} WHERE expires_at <= ?`, now);

    const rows = query<{ key: string }>(
      `SELECT key FROM ${SIGNATURE_TABLE}
       ORDER BY created_at DESC
       LIMIT -1 OFFSET ?`,
      MAX_PERSISTED_SIGNATURES,
    );
    for (const row of rows) {
      run(`DELETE FROM ${SIGNATURE_TABLE} WHERE key = ?`, row.key);
    }
  } catch {
    // Fail-open. Signature caching must never take down a provider request.
  }
}

export function storeThoughtSignature(
  toolCallId: string,
  signature: string,
  scope: string,
): void {
  prune();
  const now = Date.now();
  const key = `${scope}:${toolCallId}`;
  signatures.set(key, { signature, expiresAt: now + MEMORY_TTL_MS });
  persist(key, signature, now);

  persistedPruneCounter++;
  if (persistedPruneCounter % 100 === 0) prunePersisted();
}

export function getThoughtSignature(
  toolCallId: string,
  scope: string,
): string | null {
  prune();
  const key = `${scope}:${toolCallId}`;
  const cached = signatures.get(key);
  if (cached) return cached.signature;

  // Restart/reload fallback: hydrate the fast memory cache from SQLite.
  try {
    const now = Date.now();
    const row = get<{ signature: string; expires_at: number }>(
      `SELECT signature, expires_at FROM ${SIGNATURE_TABLE}
       WHERE key = ? AND expires_at > ?`,
      key,
      now,
    );
    if (!row) return null;
    signatures.set(key, {
      signature: row.signature,
      expiresAt: Math.min(now + MEMORY_TTL_MS, row.expires_at),
    });
    return row.signature;
  } catch {
    return null;
  }
}

/** Test/diagnostic hook that simulates a daemon restart without deleting SQLite. */
export function clearThoughtSignatureMemory(): void {
  signatures.clear();
}
