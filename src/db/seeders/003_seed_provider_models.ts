import { antigravityModels } from "../../server/providers/antigravity/models";
import { commandCodeModels } from "../../server/providers/command-code/models";
import { kiroModels } from "../../server/providers/kiro/models";
import { mimoModels } from "../../server/providers/mimo/models";
import { qoderModels } from "../../server/providers/qoder/models";
import type { ModelInfo } from "../../server/providers/types";
import { getDb, run } from "../client";

const catalogs: Record<string, ModelInfo[]> = {
  "builtin-kiro": kiroModels,
  "builtin-command-code": commandCodeModels,
  "builtin-mimo": mimoModels,
  "builtin-qoder": qoderModels,
  "builtin-antigravity": antigravityModels,
};

/**
 * Add catalog models that are not registered yet, disabled. Existing rows are
 * never touched, so a changed limit or a renamed id needs a migration too
 * (see 027).
 *
 * The builtin provider row can be missing when a custom provider already uses
 * its name. OR IGNORE does not cover foreign keys, hence the EXISTS check.
 */
export function seed(): void {
  getDb().transaction(() => {
    for (const [providerId, models] of Object.entries(catalogs)) {
      for (const m of models) {
        run(
          `INSERT OR IGNORE INTO provider_models (id, provider_id, model_id, model_name, context_length, max_output_tokens, enabled, created_at)
           SELECT ?, ?, ?, ?, ?, ?, 0, datetime('now')
           WHERE EXISTS (SELECT 1 FROM providers WHERE id = ?)`,
          `pm-${providerId}-${m.id}`,
          providerId,
          m.id,
          m.name,
          m.contextLength ?? null,
          m.maxOutputTokens ?? null,
          providerId,
        );
      }
    }
  })();
}
