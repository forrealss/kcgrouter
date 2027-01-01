import {
  ANTHROPIC_ERROR_FRAME,
  ANTHROPIC_KEEPALIVE_FRAME,
  ANTHROPIC_SSE_HEADERS,
} from "../services/anthropic-sse-encoder.service";
import * as ApiKeyScope from "../services/api-key-scope.service";
import { withEarlyStreamKeepalive } from "../services/early-stream-keepalive";
import { listAllEnabledModels } from "../services/model-registry.service";
import { handleChatRequest } from "../services/router.service";
import { estimateAnthropicInputTokens } from "../services/token-estimator.service";
import type { RouteHandler } from "./types";

function toResponse(result: {
  status: number;
  body: unknown;
  headers: Record<string, string>;
}): Response {
  if (result.body instanceof ReadableStream) {
    return new Response(result.body, {
      status: result.status,
      headers: result.headers,
    });
  }

  const payload =
    typeof result.body === "string" ? result.body : JSON.stringify(result.body);

  return new Response(payload, {
    status: result.status,
    headers: {
      "Content-Type": "application/json",
      ...result.headers,
    },
  });
}

export const v1Routes: Record<string, RouteHandler> = {
  "POST /v1/chat/completions": async (req, _params, context) => {
    const body = await req.json();
    const tokenSaver = req.headers.get("x-token-saver") as "on" | "off" | null;
    const caveman = req.headers.get("x-caveman") as "on" | "off" | null;
    const ponytail = req.headers.get("x-ponytail") as "on" | "off" | null;
    const stream = body.stream ?? false;

    if (stream) {
      const handlerPromise = handleChatRequest({
        rawBody: body,
        sourceFormat: "openai",
        targetSelector: body.model ?? "default",
        tokenSaverOverride: tokenSaver ?? undefined,
        cavemanOverride: caveman ?? undefined,
        ponytailOverride: ponytail ?? undefined,
        stream: true,
        apiKeyId: context?.apiKeyId ?? null,
        signal: req.signal,
      }).then((result) => toResponse(result));

      return withEarlyStreamKeepalive(handlerPromise, {
        signal: req.signal,
      });
    }

    const result = await handleChatRequest({
      rawBody: body,
      sourceFormat: "openai",
      targetSelector: body.model ?? "default",
      tokenSaverOverride: tokenSaver ?? undefined,
      cavemanOverride: caveman ?? undefined,
      ponytailOverride: ponytail ?? undefined,
      stream: false,
      apiKeyId: context?.apiKeyId ?? null,
      signal: req.signal,
    });

    return toResponse(result);
  },

  "POST /v1/messages": async (req, _params, context) => {
    const body = await req.json();
    const tokenSaver = req.headers.get("x-token-saver") as "on" | "off" | null;
    const caveman = req.headers.get("x-caveman") as "on" | "off" | null;
    const ponytail = req.headers.get("x-ponytail") as "on" | "off" | null;
    const stream = body.stream ?? false;

    if (stream) {
      const handlerPromise = handleChatRequest({
        rawBody: body,
        sourceFormat: "anthropic",
        targetSelector: body.model ?? "default",
        tokenSaverOverride: tokenSaver ?? undefined,
        cavemanOverride: caveman ?? undefined,
        ponytailOverride: ponytail ?? undefined,
        stream: true,
        apiKeyId: context?.apiKeyId ?? null,
        signal: req.signal,
      }).then((result) => toResponse(result));

      // Anthropic frames terminate with their own message_stop, so the
      // keepalive wrapper must not append OpenAI's [DONE] sentinel.
      return withEarlyStreamKeepalive(handlerPromise, {
        signal: req.signal,
        keepaliveFrame: ANTHROPIC_KEEPALIVE_FRAME,
        errorFrame: ANTHROPIC_ERROR_FRAME,
        errorEvent: "error",
        doneFrame: null,
        headers: ANTHROPIC_SSE_HEADERS,
      });
    }

    const result = await handleChatRequest({
      rawBody: body,
      sourceFormat: "anthropic",
      targetSelector: body.model ?? "default",
      tokenSaverOverride: tokenSaver ?? undefined,
      cavemanOverride: caveman ?? undefined,
      ponytailOverride: ponytail ?? undefined,
      stream: false,
      apiKeyId: context?.apiKeyId ?? null,
      signal: req.signal,
    });

    return toResponse(result);
  },

  "POST /v1/messages/count_tokens": async (req) => {
    let body: unknown;
    try {
      body = await req.json();
    } catch {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    // Accept any object shape (string system, block arrays, tools); reject
    // primitives/null so the estimator never dereferences a non-object body.
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    // Local character-based estimate — never forwarded upstream, so it works
    // regardless of which provider transport would actually serve the request.
    return Response.json({
      input_tokens: estimateAnthropicInputTokens(
        body as Record<string, unknown>,
      ),
    });
  },

  "GET /v1/models": (_req, _params, context) => {
    const models = listAllEnabledModels();

    // Advertise only what the calling key may actually run. Listing models a
    // request would then be refused for makes the catalogue actively
    // misleading to clients that populate a model picker from it.
    const restrictions = context?.apiKeyId
      ? ApiKeyScope.getRestrictions(context.apiKeyId)
      : null;

    const visible = restrictions
      ? models.filter(
          (m) =>
            !ApiKeyScope.checkTarget(restrictions, {
              providerId: m.providerId,
              providerName: m.prefix,
              providerPrefix: m.prefix,
              modelName: m.modelId,
              comboId: null,
            }),
        )
      : models;

    const data = visible.map((m) => ({
      id: `${m.prefix}/${m.modelId}`,
      object: "model" as const,
      created: Math.floor(new Date(m.createdAt).getTime() / 1000),
      owned_by: m.prefix,
    }));
    return Response.json({ object: "list", data });
  },
};
