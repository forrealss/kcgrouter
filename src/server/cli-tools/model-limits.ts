import { getModelByProviderAndModelId } from "../services/model-registry.service";
import { getProviderByPrefix } from "../services/provider-registry.service";

export interface ModelLimits {
  contextWindow?: number;
  maxTokens?: number;
}

/**
 * Look up the real context window / max output tokens for a routed model
 * selector (e.g. "kiro/glm-5"). Clients do not know routed ids and would
 * otherwise assume a window that is too small (constant compaction) or too
 * large (the conversation outgrows the model).
 *
 * Combo selectors (no "/" prefix) have no single fixed model, so they return
 * null and the client keeps its own defaults.
 */
export function resolveModelLimits(selector: string): ModelLimits | null {
  const slashIndex = selector.indexOf("/");
  if (slashIndex === -1) return null;

  const prefix = selector.slice(0, slashIndex);
  const modelId = selector.slice(slashIndex + 1);

  try {
    const provider = getProviderByPrefix(prefix);
    if (!provider) return null;

    const model = getModelByProviderAndModelId(provider.id, modelId);
    if (!model) return null;

    return {
      contextWindow: model.contextLength ?? undefined,
      maxTokens: model.maxOutputTokens ?? undefined,
    };
  } catch {
    // DB unavailable or lookup failed — fall back to the client's own defaults
    // rather than blocking the whole apply().
    return null;
  }
}
