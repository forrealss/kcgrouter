import type { ModelInfo } from "../types";

/**
 * The Kiro catalog; the seeder is generated from it. Ids and context windows
 * are from kiro.dev/docs, and output is capped at 64K for every model.
 * claude-haiku-5.5 and kimi-k3 are documented by display name only: their ids
 * come from other Kiro clients.
 */
export const kiroModels: ModelInfo[] = [
  // Kiro picks the model, so the context window is unknown.
  {
    id: "auto",
    name: "Auto",
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-5.5",
    name: "Claude Opus 5.5",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-5",
    name: "Claude Opus 5",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-4.8",
    name: "Claude Opus 4.8",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-4.7",
    name: "Claude Opus 4.7",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-4.6",
    name: "Claude Opus 4.6",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-opus-4.5",
    name: "Claude Opus 4.5",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-sonnet-5.5",
    name: "Claude Sonnet 5.5",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-sonnet-5",
    name: "Claude Sonnet 5",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-sonnet-4.6",
    name: "Claude Sonnet 4.6",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-sonnet-4.5",
    name: "Claude Sonnet 4.5",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-haiku-5.5",
    name: "Claude Haiku 5.5",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "claude-haiku-4.5",
    name: "Claude Haiku 4.5",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "gpt-5.6-sol",
    name: "GPT-5.6 Sol",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "gpt-5.6-terra",
    name: "GPT-5.6 Terra",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "gpt-5.6-luna",
    name: "GPT-5.6 Luna",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "amazon-ergo",
    name: "Amazon Ergo",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "kimi-k3",
    name: "Kimi K3",
    contextLength: 1_000_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "deepseek-3.2",
    name: "DeepSeek V3.2",
    contextLength: 128_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "minimax-m2.5",
    name: "MiniMax M2.5",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "minimax-m2.1",
    name: "MiniMax M2.1",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "glm-5",
    name: "GLM-5",
    contextLength: 200_000,
    maxOutputTokens: 64_000,
  },
  {
    id: "qwen3-coder-next",
    name: "Qwen3 Coder Next",
    contextLength: 256_000,
    maxOutputTokens: 64_000,
  },
];
