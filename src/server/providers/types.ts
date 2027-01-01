import type { ProviderTransport } from "../../db/schema";
import type { RetryConfig } from "./retry";

// --- Canonical Types ---

export interface CanonicalMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: CanonicalContentPart[];
  toolCallId?: string;
}

export type CanonicalContentPart =
  | { type: "text"; text: string }
  /** `image` is a data URL or a remote http(s) URL. */
  | { type: "image"; image: string }
  /** Assistant reasoning replayed from history. Adapters may ignore it. */
  | { type: "reasoning"; text: string }
  | {
      type: "tool_call";
      id: string;
      name: string;
      arguments: unknown;
      /** Gemini/Antigravity thought signature returned with the call. */
      thoughtSignature?: string;
    }
  | {
      type: "tool_result";
      toolCallId: string;
      /** Always plain text; images from the result follow as image parts. */
      content: string;
      isError?: boolean;
    };

export type CanonicalToolChoice =
  "auto" | "none" | "required" | { name: string };

export interface CacheControl {
  type: "ephemeral";
  ttl?: string;
}

export interface CanonicalRequest {
  messages: CanonicalMessage[];
  modelHint?: string;
  /** Undefined when the client sent no limit; adapters pick the default. */
  maxTokens?: number;
  temperature?: number;
  stream: boolean;
  tools?: CanonicalToolDefinition[];
  toolChoice?: CanonicalToolChoice;
  /** Stop sequences; undefined when the client sent none. */
  stop?: string[];
  /** The client's own wording ("low", "xhigh", ...); adapters must clamp it. */
  reasoningEffort?: string;
  /** The client's request-level Anthropic `cache_control`. */
  cacheControl?: CacheControl;
}

export interface CanonicalToolDefinition {
  name: string;
  description?: string;
  parameters?: unknown;
}

export interface CanonicalUsage {
  /** Whole prompt, including cache reads and cache writes. */
  inputTokens: number;
  /** Everything generated, including reasoning tokens. */
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

export type CanonicalFinishReason =
  | "stop"
  | "length"
  | "tool_call"
  /** The upstream refused or filtered the answer. */
  | "content_filter"
  | "error";

export interface CanonicalResponse {
  message: CanonicalMessage;
  usage: CanonicalUsage;
  finishReason: CanonicalFinishReason;
}

export interface CanonicalStreamChunk {
  delta?: string;
  reasoning?: string;
  toolCallStart?: {
    toolCallId: string;
    toolName: string;
    /** Retained internally so a follow-up tool result can replay it. */
    thoughtSignature?: string;
  };
  toolCallDelta?: {
    toolCallId: string;
    arguments: string;
  };
  finishReason?: CanonicalFinishReason;
  usage?: CanonicalUsage;
}

// --- Provider Adapter Interface ---

/**
 * Optional per-request options passed from the router to an adapter. Today it
 * carries the provider's retry policy (stored per provider record and editable
 * from the UI); the adapter forwards it into `fetchWithRetry`. Undefined means
 * "use the global defaults".
 */
export interface AdapterRequestOptions {
  retry?: RetryConfig;
  /** Extra headers, for an adapter that delegates to another adapter. */
  headers?: Record<string, string>;
  /** Overrides the budget for response headers (see fetchWithRetry). */
  timeoutMs?: number;
}

export interface AdapterCredential {
  apiKey: string;
  /** Local account id: a stable per-account seed that is not a secret. */
  accountId?: string;
}

export interface ProviderAdapter {
  readonly transport: ProviderTransport;
  send(
    request: CanonicalRequest,
    credential: AdapterCredential,
    model: string,
    baseUrl?: string,
    opts?: AdapterRequestOptions,
  ): Promise<CanonicalResponse>;
  sendStream(
    request: CanonicalRequest,
    credential: AdapterCredential,
    model: string,
    baseUrl?: string,
    opts?: AdapterRequestOptions,
  ): Promise<ReadableStream<CanonicalStreamChunk>>;
}

// --- Model Info ---

export interface ModelInfo {
  id: string;
  name: string;
  contextLength?: number;
  maxOutputTokens?: number;
}

// --- Provider Config ---

export interface ProviderConfig {
  transport: ProviderTransport;
  baseUrl: string;
  authType: "apikey" | "oauth";
  authHeader: string;
  defaultHeaders?: Record<string, string>;
  defaultModels?: ModelInfo[];
}
