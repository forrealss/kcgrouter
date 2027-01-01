/**
 * Builds the Kiro wire payload from a CanonicalRequest.
 *
 * This is the most complex part of the Kiro adapter because Kiro enforces
 * strict conversation-shape rules:
 *   - History must open with a user turn, and the current message is one too
 *   - Turns must strictly alternate user/assistant
 *   - Every tool use needs a result in the next user turn, and vice versa
 *   - Tools schema lives on currentMessage only, not history
 *   - System messages are inlined into the first user message
 */
import { randomUUID } from "node:crypto";
import { extractSystemText, parseToolArguments } from "../helpers";
import type { CanonicalMessage, CanonicalRequest } from "../types";
import {
  convertTools,
  dataUrlToKiroImage,
  isPlainObject,
  modelSupportsImages,
  normalizeModelId,
  toKiroToolName,
  wrapSystemMessage,
} from "./schema";
import type {
  KiroAssistantTurn,
  KiroImage,
  KiroMessage,
  KiroToolResult,
  KiroUserTurn,
} from "./types";

const DEFAULT_MAX_TOKENS = 32_000;
const MAX_OUTPUT_TOKENS = 64_000;

const EMPTY_TURN = "(empty)";

function joinText(...texts: string[]): string {
  return texts.filter(Boolean).join("\n\n");
}

function textOf(msg: CanonicalMessage): string {
  return msg.content
    .flatMap((p) => (p.type === "text" ? [p.text] : []))
    .join("\n");
}

/** Converts a user or tool message. */
function toUserTurn(msg: CanonicalMessage, modelId: string): KiroUserTurn {
  const images: KiroImage[] = [];
  const toolResults: KiroToolResult[] = [];
  let omittedImages = 0;

  for (const part of msg.content) {
    if (part.type === "image") {
      const image = modelSupportsImages(modelId)
        ? dataUrlToKiroImage(part.image)
        : null;
      if (image) images.push(image);
      else omittedImages++;
    } else if (part.type === "tool_result") {
      toolResults.push({
        toolUseId: part.toolCallId,
        status: part.isError ? "error" : "success",
        // Kiro rejects an empty string.
        content: [{ text: part.content || "(no output)" }],
      });
    }
  }

  const reason = modelSupportsImages(modelId)
    ? "only inline base64 images are supported"
    : "this model does not accept images";
  const turn: KiroUserTurn = {
    content: joinText(
      textOf(msg),
      omittedImages > 0 ? `[${omittedImages} image(s) omitted: ${reason}]` : "",
    ),
    modelId,
    origin: "AI_EDITOR",
  };
  if (images.length > 0) turn.images = images;
  if (toolResults.length > 0) turn.userInputMessageContext = { toolResults };
  return turn;
}

function toAssistantTurn(msg: CanonicalMessage): KiroAssistantTurn {
  const toolUses = msg.content.flatMap((p) => {
    if (p.type !== "tool_call") return [];
    const input = parseToolArguments(p.arguments);
    return [
      {
        toolUseId: p.id,
        name: toKiroToolName(p.name),
        input: isPlainObject(input) ? input : {},
      },
    ];
  });
  return {
    content: textOf(msg),
    ...(toolUses.length > 0 ? { toolUses } : {}),
  };
}

/** Appends a turn, merging it into the last one when both have the same role. */
function appendTurn(turns: KiroMessage[], next: KiroMessage): void {
  const last = turns[turns.length - 1];

  if (last?.userInputMessage && next.userInputMessage) {
    const into = last.userInputMessage;
    const from = next.userInputMessage;
    into.content = joinText(into.content, from.content);
    if (from.images) into.images = [...(into.images ?? []), ...from.images];
    const results = from.userInputMessageContext?.toolResults;
    if (results) {
      into.userInputMessageContext = {
        toolResults: [
          ...(into.userInputMessageContext?.toolResults ?? []),
          ...results,
        ],
      };
    }
    return;
  }

  if (last?.assistantResponseMessage && next.assistantResponseMessage) {
    const into = last.assistantResponseMessage;
    const from = next.assistantResponseMessage;
    into.content = joinText(into.content, from.content);
    if (from.toolUses) {
      into.toolUses = [...(into.toolUses ?? []), ...from.toolUses];
    }
    return;
  }

  turns.push(next);
}

/**
 * Kiro rejects a tool result without its call and a call without its result
 * (truncated or interrupted history). The unpaired half becomes plain text.
 */
function pairToolCalls(turns: KiroMessage[]): void {
  turns.forEach(({ userInputMessage: user }, i) => {
    if (!user) return;
    const assistant = turns[i - 1]?.assistantResponseMessage;
    const unanswered = new Map(
      assistant?.toolUses?.map((use) => [use.toolUseId, use]),
    );

    const paired: KiroToolResult[] = [];
    for (const result of user.userInputMessageContext?.toolResults ?? []) {
      if (unanswered.delete(result.toolUseId)) {
        paired.push(result);
        continue;
      }
      const body = result.content.map((c) => c.text).join("\n");
      user.content = joinText(
        user.content,
        `[Tool Result (${result.toolUseId})]\n${body}`,
      );
    }
    if (paired.length > 0) {
      user.userInputMessageContext = { toolResults: paired };
    } else {
      delete user.userInputMessageContext;
    }

    if (!assistant?.toolUses || unanswered.size === 0) return;
    for (const use of unanswered.values()) {
      assistant.content = joinText(
        assistant.content,
        `[Tool call: ${use.name}(${JSON.stringify(use.input)})]`,
      );
    }
    const answered = assistant.toolUses.filter(
      (use) => !unanswered.has(use.toolUseId),
    );
    if (answered.length > 0) assistant.toolUses = answered;
    else delete assistant.toolUses;
  });
}

/** Translates canonical messages into Kiro's wire format. */
function translateMessages(
  req: CanonicalRequest,
  modelId: string,
): { history: KiroMessage[]; currentMessage: KiroUserTurn } {
  const syntheticUserTurn = (content: string): KiroUserTurn => ({
    content,
    modelId,
    origin: "AI_EDITOR",
  });

  const turns: KiroMessage[] = [];
  for (const msg of req.messages) {
    if (msg.role === "system") continue;
    appendTurn(
      turns,
      msg.role === "assistant"
        ? { assistantResponseMessage: toAssistantTurn(msg) }
        : { userInputMessage: toUserTurn(msg, modelId) },
    );
  }

  const first = turns[0]?.userInputMessage ?? syntheticUserTurn("");
  if (!turns[0]?.userInputMessage) turns.unshift({ userInputMessage: first });
  const currentMessage =
    turns[turns.length - 1]?.userInputMessage ?? syntheticUserTurn("...");
  if (!turns[turns.length - 1]?.userInputMessage) {
    turns.push({ userInputMessage: currentMessage });
  }

  pairToolCalls(turns);

  const system = extractSystemText(req);
  if (system) {
    first.content = joinText(wrapSystemMessage(system), first.content);
  }

  for (const { userInputMessage: user, assistantResponseMessage } of turns) {
    if (assistantResponseMessage) {
      assistantResponseMessage.content ||= EMPTY_TURN;
    }
    if (user && !user.images && !user.userInputMessageContext) {
      user.content ||= EMPTY_TURN;
    }
  }

  return { history: turns.slice(0, -1), currentMessage };
}

/** Kiro rejects tool uses in history when the request declares no tools. */
function synthesizeTools(history: KiroMessage[]): Record<string, unknown>[] {
  const names = history.flatMap(
    (turn) =>
      turn.assistantResponseMessage?.toolUses?.map((use) => use.name) ?? [],
  );
  return convertTools(
    [...new Set(names)].filter(Boolean).map((name) => ({ name })),
  );
}

/** Wire name to the client's name, for restoring truncated names in replies. */
export function kiroToolNames(req: CanonicalRequest): Map<string, string> {
  const names = [
    ...(req.tools ?? []).map((t) => t.name),
    ...req.messages.flatMap((m) =>
      m.content.flatMap((p) => (p.type === "tool_call" ? [p.name] : [])),
    ),
  ];
  return new Map(names.map((name) => [toKiroToolName(name), name]));
}

const EFFORTS = ["low", "medium", "high", "xhigh", "max"];

/**
 * Per-family reasoning fields, or undefined for models without an effort
 * setting: those reject the field.
 */
function reasoningFields(
  modelId: string,
  requested: string | undefined,
): Record<string, unknown> | undefined {
  let effort = requested?.toLowerCase();
  if (effort === "minimal") effort = "low";

  if (modelId.startsWith("gpt-5.6-") && effort === "none") {
    return { reasoning: { effort } };
  }
  if (!effort || !EFFORTS.includes(effort)) return undefined;
  if (modelId.startsWith("gpt-5.6-") || modelId === "amazon-ergo") {
    return { reasoning: { effort } };
  }

  const version = /^claude-(?:opus|sonnet)-(\d+(?:\.\d)?)$/.exec(modelId)?.[1];
  if (!version || Number(version) < 4.6) return undefined;
  if (version === "4.6" && effort === "xhigh") effort = "high";
  return {
    output_config: { effort },
    thinking: { type: "adaptive", display: "summarized" },
  };
}

export function buildKiroPayload(
  req: CanonicalRequest,
  model: string,
): Record<string, unknown> {
  const modelId = normalizeModelId(model);
  const { history, currentMessage } = translateMessages(req, modelId);

  const tools = req.tools?.length
    ? convertTools(req.tools)
    : synthesizeTools(history);
  if (tools.length > 0) {
    currentMessage.userInputMessageContext = {
      ...currentMessage.userInputMessageContext,
      tools,
    };
  }

  const reasoning = reasoningFields(modelId, req.reasoningEffort);
  return {
    conversationState: {
      chatTriggerType: "MANUAL",
      conversationId: randomUUID(),
      currentMessage: { userInputMessage: currentMessage },
      history,
    },
    inferenceConfig: {
      maxTokens:
        req.maxTokens && req.maxTokens > 0
          ? Math.min(req.maxTokens, MAX_OUTPUT_TOKENS)
          : DEFAULT_MAX_TOKENS,
      // Models that think adaptively answer 400 to a temperature.
      ...(req.temperature !== undefined && !reasoning
        ? { temperature: req.temperature }
        : {}),
    },
    ...(reasoning ? { additionalModelRequestFields: reasoning } : {}),
  };
}
