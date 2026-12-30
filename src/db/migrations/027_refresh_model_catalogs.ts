export const id = 27;

type LimitColumn = "context_length" | "max_output_tokens";

/**
 * Move a seeded limit to its new value, only where the row still holds the old
 * shipped one, so a limit the user edited is kept.
 */
function updateLimit(
  providerId: string,
  modelIds: string[],
  column: LimitColumn,
  from: number,
  to: number,
): string {
  return `
  UPDATE provider_models SET ${column} = ${to}
    WHERE provider_id = '${providerId}'
      AND model_id IN (${modelIds.map((m) => `'${m}'`).join(", ")})
      AND ${column} = ${from};`;
}

interface Replacement {
  providerId: string;
  prefix: string;
  /** Retired ids, all served by `to` now. */
  from: string[];
  to: string;
  name: string;
  /** Shipped limits as [old, new]. */
  context: [number, number];
  maxOutput: [number, number];
}

/**
 * Point everything that stores a retired model id at its successor.
 *
 * The successor is enabled if any of the retired rows was (or if it already
 * existed and was enabled), and a limit the user edited is carried over.
 */
function replaceModel(r: Replacement): string {
  const retired = r.from.map((m) => `'${m}'`).join(", ");
  const statements = [
    `INSERT INTO provider_models (id, provider_id, model_id, model_name, context_length, max_output_tokens, enabled, created_at)
    SELECT 'pm-${r.providerId}-${r.to}', '${r.providerId}', '${r.to}', '${r.name}',
      COALESCE(MIN(NULLIF(context_length, ${r.context[0]})), ${r.context[1]}),
      COALESCE(MIN(NULLIF(max_output_tokens, ${r.maxOutput[0]})), ${r.maxOutput[1]}),
      MAX(enabled), MIN(created_at)
    FROM provider_models
    WHERE provider_id = '${r.providerId}' AND model_id IN (${retired})
    HAVING COUNT(*) > 0
    ON CONFLICT DO UPDATE SET enabled = MAX(enabled, excluded.enabled)`,
    `DELETE FROM provider_models
    WHERE provider_id = '${r.providerId}' AND model_id IN (${retired})`,
    `UPDATE combo_members SET model_name = '${r.to}'
    WHERE model_name IN (${retired})
      AND provider_account_id IN (
        SELECT id FROM provider_accounts WHERE provider_id = '${r.providerId}'
      )`,
  ];

  // allowed_models is a JSON array of ids, so a quoted match is a whole entry.
  // A bare id may also name a model on a custom provider, so it is kept and the
  // successor is added next to it.
  for (const old of r.from) {
    for (const [match, successor, next] of [
      [
        `"${r.prefix}/${old}"`,
        `"${r.prefix}/${r.to}"`,
        `"${r.prefix}/${r.to}"`,
      ],
      [`"${old}"`, `"${r.to}"`, `"${old}","${r.to}"`],
    ]) {
      statements.push(
        `UPDATE api_keys SET allowed_models = replace(allowed_models, '${match}', '${next}')
    WHERE instr(allowed_models, '${match}') > 0
      AND instr(allowed_models, '${successor}') = 0`,
      );
    }
  }

  return statements.map((s) => `\n  ${s};`).join("");
}

const KIRO_GPT = ["gpt-5.6-sol", "gpt-5.6-terra", "gpt-5.6-luna"];

// The seeder only inserts missing rows, so limits and ids that changed since
// they were seeded are fixed here. Models that are merely no longer listed
// keep their rows: combos and API keys refer to them by id.
export const sql = [
  updateLimit("builtin-kiro", KIRO_GPT, "context_length", 272000, 1000000),
  updateLimit(
    "builtin-kiro",
    ["claude-sonnet-5", ...KIRO_GPT],
    "max_output_tokens",
    128000,
    64000,
  ),
  updateLimit(
    "builtin-kiro",
    ["deepseek-3.2"],
    "context_length",
    200000,
    128000,
  ),
  updateLimit(
    "builtin-kiro",
    ["qwen3-coder-next"],
    "context_length",
    200000,
    256000,
  ),
  updateLimit(
    "builtin-command-code",
    ["moonshotai/Kimi-K3", "MiniMaxAI/MiniMax-M3"],
    "context_length",
    256000,
    1000000,
  ),
  updateLimit(
    "builtin-command-code",
    ["zai-org/GLM-5.2", "Qwen/Qwen3.8-Max"],
    "context_length",
    200000,
    1000000,
  ),
  updateLimit(
    "builtin-qoder",
    ["ultimate", "efficient"],
    "context_length",
    131072,
    200000,
  ),
  updateLimit("builtin-qoder", ["ultimate"], "max_output_tokens", 32768, 65536),
  replaceModel({
    providerId: "builtin-command-code",
    prefix: "command-code",
    from: ["xiaomi/mimo-v2.5-pro"],
    to: "xiaomi/mimo-v2.6-pro",
    name: "MiMo V2.6 Pro",
    context: [1000000, 1048576],
    maxOutput: [131072, 131072],
  }),
  replaceModel({
    providerId: "builtin-mimo",
    prefix: "mimo",
    from: ["mimo-v2.5-pro"],
    to: "mimo-v2.6-pro",
    name: "MiMo V2.6 Pro",
    context: [1050000, 1048576],
    maxOutput: [32768, 131072],
  }),
  replaceModel({
    providerId: "builtin-mimo",
    prefix: "mimo",
    from: ["mimo-v2.5", "mimo-v2-omni", "mimo-v2-flash"],
    to: "mimo-v2.6-flash",
    name: "MiMo V2.6 Flash",
    context: [1050000, 1048576],
    maxOutput: [32768, 131072],
  }),
].join("");
