import type { ModelInfo } from "../types";

/** 1.05M context / 128K output, shared by every current full-size model. */
const LIMITS = { contextLength: 1_050_000, maxOutputTokens: 128_000 };

export const openaiModels: ModelInfo[] = [
  { id: "gpt-6-sol", name: "GPT-6 Sol", ...LIMITS },
  { id: "gpt-6-luna", name: "GPT-6 Luna", ...LIMITS },
  { id: "gpt-5.6-sol", name: "GPT-5.6 Sol", ...LIMITS },
  { id: "gpt-5.6-terra", name: "GPT-5.6 Terra", ...LIMITS },
  { id: "gpt-5.6-luna", name: "GPT-5.6 Luna", ...LIMITS },
  { id: "gpt-5.5", name: "GPT-5.5", ...LIMITS },
  { id: "gpt-5.4", name: "GPT-5.4", ...LIMITS },
  {
    id: "gpt-5.4-mini",
    name: "GPT-5.4 Mini",
    contextLength: 400_000,
    maxOutputTokens: 128_000,
  },
  // OpenAI runs tools for these through the Responses API only, which this
  // transport does not speak.
  { id: "gpt-6.3-astra", name: "GPT-6.3 Astra (no tools)", ...LIMITS },
  { id: "gpt-6.2-sol", name: "GPT-6.2 Sol (no tools)", ...LIMITS },
  { id: "gpt-6.1-terra", name: "GPT-6.1 Terra (no tools)", ...LIMITS },
];
