import type { ModelInfo } from "../types";

function model(
  id: string,
  name: string,
  maxOutputTokens = 65_536,
  contextLength = 200_000,
): ModelInfo {
  return { id, name, contextLength, maxOutputTokens };
}

// Static defaults mirroring 9router's qoder provider registry. The live
// catalog (COSY-signed /algo/api/v2/model/list) is authoritative at request
// time; these seed the UI + "default models" endpoint and the fallback
// model_config blocks.
export const qoderModels: ModelInfo[] = [
  model("ultimate", "Ultimate"),
  model("auto", "Auto", 32_768),
  model("performance", "Performance"),
  model("efficient", "Efficient", 32_768),
  model("lite", "Lite", 32_768),
  model("qmodel_38max", "Qwen3.8-Max"),
  model("qmodel_latest", "Qwen3.7-Max"),
  model("qmodel", "Qwen3.7-Plus"),
  model("qfmodel", "Qwen3.8-Flash"),
  model("kmodel_latest", "Kimi-K3"),
  model("kmodel", "Kimi-K2.7-Code"),
  model("gmodel", "GLM-5.3"),
  model("gfmodel", "GLM-5.3-Flash"),
  model("dmodel", "DeepSeek-V4-Pro"),
  model("dfmodel", "DeepSeek-V4-Flash"),
  model("mmodel", "MiniMax-M3"),
  model("smodel", "Sonus", 65_536, 180_000),
  model("cmodel", "Cantus", 65_536, 180_000),
];
