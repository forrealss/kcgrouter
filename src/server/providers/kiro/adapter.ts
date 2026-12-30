import { randomUUID } from "node:crypto";
import { carryRetryMeta, fetchWithRetry, providerError } from "../retry";
import type {
  AdapterCredential,
  AdapterRequestOptions,
  CanonicalContentPart,
  CanonicalRequest,
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../types";
import { kiroConfig } from "./config";
import { kiroIdentityHeaders } from "./identity";
import { kiroModels } from "./models";
import { buildKiroPayload, kiroToolNames } from "./payload";
import { normalizeModelId } from "./schema";
import { createKiroStream } from "./stream";

/** Resolves the model context window used for the token-usage fallback. */
function resolveContextWindow(model: string): number {
  const id = normalizeModelId(model.split("/").pop() ?? model);
  return kiroModels.find((m) => m.id === id)?.contextLength ?? 200_000;
}

function buildKiroHeaders(apiKey: string): Record<string, string> {
  return {
    ...kiroConfig.defaultHeaders,
    ...kiroIdentityHeaders("streaming"),
    "Amz-Sdk-Request": "attempt=1; max=3",
    "Amz-Sdk-Invocation-Id": randomUUID(),
    "x-amzn-bedrock-cache-control": "enable",
    tokentype: "API_KEY",
    Authorization: `Bearer ${apiKey}`,
  };
}

async function sendStream(
  req: CanonicalRequest,
  credential: AdapterCredential,
  model: string,
  baseUrl?: string,
  opts?: AdapterRequestOptions,
): Promise<ReadableStream<CanonicalStreamChunk>> {
  const base = (baseUrl ?? kiroConfig.baseUrl).replace(/\/+$/, "");

  const res = await fetchWithRetry(
    `${base}/generateAssistantResponse`,
    {
      method: "POST",
      headers: { ...buildKiroHeaders(credential.apiKey), ...opts?.headers },
      body: JSON.stringify(buildKiroPayload(req, model)),
    },
    { providerName: "Kiro", retry: opts?.retry },
  );

  if (!res.ok) {
    const text = await res.text();
    throw providerError("Kiro", res, text);
  }

  return carryRetryMeta(
    createKiroStream(res, {
      contextWindow: resolveContextWindow(model),
      toolNames: kiroToolNames(req),
    }),
    res,
  );
}

/** Kiro always answers with an event stream, so send() collects it. */
async function send(
  ...args: Parameters<typeof sendStream>
): Promise<CanonicalResponse> {
  const stream = await sendStream(...args);

  let text = "";
  let reasoning = "";
  let usage: CanonicalResponse["usage"] = { inputTokens: 0, outputTokens: 0 };
  let finishReason: CanonicalResponse["finishReason"] = "stop";
  const toolCalls = new Map<string, { name: string; arguments: string }>();

  for await (const chunk of stream) {
    text += chunk.delta ?? "";
    reasoning += chunk.reasoning ?? "";
    if (chunk.toolCallStart) {
      const { toolCallId, toolName } = chunk.toolCallStart;
      toolCalls.set(toolCallId, { name: toolName, arguments: "" });
    }
    if (chunk.toolCallDelta) {
      const call = toolCalls.get(chunk.toolCallDelta.toolCallId);
      if (call) call.arguments += chunk.toolCallDelta.arguments;
    }
    usage = chunk.usage ?? usage;
    finishReason = chunk.finishReason ?? finishReason;
  }

  const content: CanonicalContentPart[] = [];
  if (reasoning) content.push({ type: "reasoning", text: reasoning });
  if (text) content.push({ type: "text", text });
  for (const [id, call] of toolCalls) {
    content.push({
      type: "tool_call",
      id,
      name: call.name,
      // An empty string would be invalid JSON for downstream clients.
      arguments: call.arguments || {},
    });
  }

  return carryRetryMeta(
    { message: { role: "assistant", content }, usage, finishReason },
    stream,
  );
}

export const kiroAdapter: ProviderAdapter = {
  transport: "kiro",
  send,
  sendStream,
};
