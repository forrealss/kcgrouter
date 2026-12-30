import type { ModelInfo } from "../types";

const LIMITS = { contextLength: 1_000_000, maxOutputTokens: 128_000 };

export const anthropicModels: ModelInfo[] = [
  // Opus 5.6 and Fable 5.2 need an organization with 30-day data retention.
  { id: "claude-opus-5-6", name: "Claude Opus 5.6", ...LIMITS },
  { id: "claude-opus-5-5", name: "Claude Opus 5.5", ...LIMITS },
  { id: "claude-opus-5", name: "Claude Opus 5", ...LIMITS },
  { id: "claude-opus-4-8", name: "Claude Opus 4.8", ...LIMITS },
  { id: "claude-sonnet-5-6", name: "Claude Sonnet 5.6", ...LIMITS },
  { id: "claude-sonnet-5-5", name: "Claude Sonnet 5.5", ...LIMITS },
  { id: "claude-sonnet-5", name: "Claude Sonnet 5", ...LIMITS },
  { id: "claude-sonnet-4-6", name: "Claude Sonnet 4.6", ...LIMITS },
  { id: "claude-haiku-5-5", name: "Claude Haiku 5.5", ...LIMITS },
  { id: "claude-fable-5-2", name: "Claude Fable 5.2", ...LIMITS },
  {
    id: "claude-haiku-4-5-20251001",
    name: "Claude Haiku 4.5",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
];
