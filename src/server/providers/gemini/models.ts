import type { ModelInfo } from "../types";

/**
 * Highest `maxOutputTokens` Gemini answers in one request. Above it Gemini 4
 * switches to multi-request continuation, which is not supported here.
 */
export const GEMINI_MAX_OUTPUT_TOKENS = 65_536;

const model = (id: string, name: string): ModelInfo => ({
  id,
  name,
  contextLength: 1_048_576,
  maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
});

export const geminiModels: ModelInfo[] = [
  model("gemini-4-carbon", "Gemini 4 Carbon"),
  model("gemini-4-neon", "Gemini 4 Neon"),
  model("gemini-helium", "Gemini Helium"),
  model("gemini-4-hydrogen", "Gemini 4 Hydrogen"),
  model("gemini-3.8-flash", "Gemini 3.8 Flash"),
  model("gemini-3.6-flash", "Gemini 3.6 Flash"),
  model("gemini-3.5-flash-lite", "Gemini 3.5 Flash-Lite"),
  model("gemini-3.1-pro-preview", "Gemini 3.1 Pro (Preview)"),
];
