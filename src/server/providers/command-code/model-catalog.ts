import type { ModelInfo } from "../types";
import { isClaudeModel } from "./adapter";
import { commandCodeConfig } from "./config";

const FETCH_TIMEOUT_MS = 15_000;

interface CatalogRow {
  id: string;
  name?: string;
  context_length?: number | null;
  supported_endpoints?: string[];
}

/** Whether the adapter can call this model on an endpoint that serves it. */
function isUsable(row: CatalogRow): boolean {
  const endpoint = isClaudeModel(row.id) ? "/messages" : "/chat/completions";
  return row.supported_endpoints?.includes(endpoint) ?? false;
}

/**
 * Fetches the live Command Code catalog, which is public (no API key).
 * Throws with a user-facing message when it cannot be read or is empty.
 */
export async function fetchCommandCodeModels(
  baseUrl: string = commandCodeConfig.baseUrl,
): Promise<ModelInfo[]> {
  const url = `${baseUrl.replace(/\/+$/, "")}/provider/v1/models`;

  let res: Response;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  } catch (err) {
    throw new Error(
      `Failed to reach ${url}: ${err instanceof Error ? err.message : "network error"}`,
    );
  }
  if (!res.ok) throw new Error(`Failed to fetch models (HTTP ${res.status})`);

  const body = (await res.json().catch(() => null)) as {
    data?: CatalogRow[];
  } | null;
  const rows = Array.isArray(body?.data) ? body.data : [];
  const models = rows
    .filter((row) => typeof row?.id === "string" && isUsable(row))
    .map((row) => ({
      id: row.id,
      name: row.name || row.id,
      contextLength: row.context_length ?? undefined,
    }));
  if (models.length === 0) throw new Error("Provider returned no models");
  return models;
}
