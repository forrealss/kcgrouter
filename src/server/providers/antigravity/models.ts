import type { ModelInfo } from "../types";

/**
 * Model catalog for the Antigravity transport, mirroring the upstream models
 * exposed through Google's Cloud Code `v1internal` API. The tier suffixes
 * (xhigh/high/medium/low) select the upstream thinking tier. The output limits
 * here are enforced on requests; Gemini 4 advertises more than its 65,536, but
 * only through multi-request continuation, which is not supported here.
 */
export const antigravityModels: ModelInfo[] = [
  {
    id: "gemini-4-carbon-high",
    name: "Gemini 4 Carbon (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-carbon-medium",
    name: "Gemini 4 Carbon (Medium)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-carbon-low",
    name: "Gemini 4 Carbon (Low)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-neon-xhigh",
    name: "Gemini 4 Neon (Extra High)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-neon-high",
    name: "Gemini 4 Neon (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-neon-medium",
    name: "Gemini 4 Neon (Medium)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-neon-low",
    name: "Gemini 4 Neon (Low)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-hydrogen-xhigh",
    name: "Gemini 4 Hydrogen (Extra High)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-hydrogen-high",
    name: "Gemini 4 Hydrogen (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-hydrogen-medium",
    name: "Gemini 4 Hydrogen (Medium)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "gemini-4-hydrogen-low",
    name: "Gemini 4 Hydrogen (Low)",
    contextLength: 1_048_576,
    maxOutputTokens: 65_536,
  },
  {
    id: "claude-opus-5-5-high",
    name: "Claude Opus 5.5 (High)",
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-5-5-medium",
    name: "Claude Opus 5.5 (Medium)",
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-opus-5-5-low",
    name: "Claude Opus 5.5 (Low)",
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-sonnet-5-5-high",
    name: "Claude Sonnet 5.5 (High)",
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-sonnet-5-5-medium",
    name: "Claude Sonnet 5.5 (Medium)",
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "claude-sonnet-5-5-low",
    name: "Claude Sonnet 5.5 (Low)",
    contextLength: 1_000_000,
    maxOutputTokens: 128_000,
  },
  {
    id: "gemini-3.8-flash-high",
    name: "Gemini 3.8 Flash (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "gemini-3.8-flash-medium",
    name: "Gemini 3.8 Flash (Medium)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "gemini-3.8-flash-low",
    name: "Gemini 3.8 Flash (Low)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "gemini-3.7-flash-high",
    name: "Gemini 3.7 Flash (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "gemini-3.7-flash-medium",
    name: "Gemini 3.7 Flash (Medium)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "gemini-3.6-flash-high",
    name: "Gemini 3.6 Flash (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "gemini-pro-agent",
    name: "Gemini 3.1 Pro (High)",
    contextLength: 1_048_576,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-sonnet-4-6",
    name: "Claude Sonnet 4.6 (Thinking)",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-4-6-thinking",
    name: "Claude Opus 4.6 (Thinking)",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "gpt-oss-120b-medium",
    name: "GPT-OSS 120B (Medium)",
    contextLength: 131_072,
    maxOutputTokens: 32_768,
  },
];

/**
 * Ids Google no longer serves, or only serves under another name. Mapped when
 * the request is sent, so combos that use them keep working.
 */
const WIRE_MODELS: Record<string, string> = {
  "gemini-3.7-flash-high": "gemini-3.7-flash-tiered",
  "gemini-3.7-flash-medium": "gemini-3.7-flash-tiered",
  "gemini-3.7-flash-low": "gemini-3.7-flash-tiered",
  "gemini-3.6-flash-high": "gemini-3.6-flash-tiered",
  "gemini-3.6-flash-medium": "gemini-3.6-flash-tiered",
  "gemini-3.6-flash-low": "gemini-3.6-flash-tiered",
  "gemini-3.1-pro-high": "gemini-pro-agent",
};

export function resolveWireModel(model: string): string {
  return WIRE_MODELS[model] ?? model;
}
