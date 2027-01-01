import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { antigravityConfig } from "../../server/providers/antigravity/config";
import { antigravityModels } from "../../server/providers/antigravity/models";
import { commandCodeConfig } from "../../server/providers/command-code/config";
import { commandCodeModels } from "../../server/providers/command-code/models";
import { kiroConfig } from "../../server/providers/kiro/config";
import { kiroModels } from "../../server/providers/kiro/models";
import { mimoConfig } from "../../server/providers/mimo/config";
import { mimoModels } from "../../server/providers/mimo/models";
import { qoderConfig } from "../../server/providers/qoder/config";
import { qoderModels } from "../../server/providers/qoder/models";
import { closeDb, get, query, run } from "../client";
import { applyMigrations, migrations, runMigrations } from "../migrations";

const originalDbPath = process.env.DB_PATH;
const dir = mkdtempSync(join(tmpdir(), "kcg-migrations-"));
let dbCount = 0;

beforeEach(() => {
  process.env.DB_PATH = join(dir, `${dbCount++}.sqlite`);
});

afterAll(() => {
  closeDb();
  if (originalDbPath === undefined) delete process.env.DB_PATH;
  else process.env.DB_PATH = originalDbPath;
  rmSync(dir, { recursive: true, force: true });
});

const OLD_KIRO_URL = "https://codewhisperer.us-east-1.amazonaws.com";
const NEW_KIRO_URL = "https://q.us-east-1.amazonaws.com";

/** The rows 0.16.1 seeded: provider, model id, context, max output. */
const OLD_SEED: Array<[string, string, number, number]> = [
  ["builtin-kiro", "claude-sonnet-5", 1000000, 128000],
  ["builtin-kiro", "claude-sonnet-4.5", 200000, 64000],
  ["builtin-kiro", "claude-haiku-4.5", 200000, 64000],
  ["builtin-kiro", "deepseek-3.2", 200000, 64000],
  ["builtin-kiro", "minimax-m2.5", 200000, 64000],
  ["builtin-kiro", "glm-5", 200000, 64000],
  ["builtin-kiro", "qwen3-coder-next", 200000, 64000],
  ["builtin-kiro", "gpt-5.6-sol", 272000, 128000],
  ["builtin-kiro", "gpt-5.6-terra", 272000, 128000],
  ["builtin-kiro", "gpt-5.6-luna", 272000, 128000],
  ["builtin-command-code", "xiaomi/mimo-v2.5-pro", 1000000, 131072],
  ["builtin-command-code", "deepseek/deepseek-v4-pro", 1000000, 131072],
  ["builtin-command-code", "moonshotai/Kimi-K3", 256000, 65536],
  ["builtin-command-code", "MiniMaxAI/MiniMax-M3", 256000, 65536],
  ["builtin-command-code", "zai-org/GLM-5.2", 200000, 32000],
  ["builtin-command-code", "Qwen/Qwen3.8-Max", 200000, 32000],
  ["builtin-mimo", "mimo-v2.5-pro", 1050000, 32768],
  ["builtin-mimo", "mimo-v2.5", 1050000, 32768],
  ["builtin-mimo", "mimo-v2-omni", 1050000, 32768],
  ["builtin-mimo", "mimo-v2-flash", 1050000, 32768],
  ["builtin-qoder", "ultimate", 131072, 32768],
  ["builtin-qoder", "efficient", 131072, 32768],
  ["builtin-antigravity", "gemini-3.8-flash-medium", 1048576, 64000],
  ["builtin-antigravity", "gemini-3.8-flash-high", 1048576, 64000],
  ["builtin-antigravity", "gemini-pro-agent", 1048576, 64000],
  ["builtin-antigravity", "claude-sonnet-4-6", 200000, 64000],
  ["builtin-antigravity", "claude-opus-4-6-thinking", 200000, 64000],
  ["builtin-antigravity", "gpt-oss-120b-medium", 131072, 32768],
];

const CATALOGS = {
  "builtin-kiro": kiroModels,
  "builtin-command-code": commandCodeModels,
  "builtin-mimo": mimoModels,
  "builtin-qoder": qoderModels,
  "builtin-antigravity": antigravityModels,
};

const CONFIGS = [
  kiroConfig,
  commandCodeConfig,
  mimoConfig,
  qoderConfig,
  antigravityConfig,
];

const migrateBelow = (id: number) =>
  applyMigrations(migrations.filter((m) => m.id < id));

function addProvider(id: string, transport: string, url: string): void {
  run(
    `INSERT OR IGNORE INTO providers (id, name, transport, base_url, is_builtin, prefix, created_at)
     VALUES (?, ?, ?, ?, 1, ?, '2026-01-01')`,
    id,
    id,
    transport,
    url,
    id.replace("builtin-", ""),
  );
}

function addAccount(id: string, providerId: string): void {
  run(
    `INSERT INTO provider_accounts (id, provider_id, label, credential_enc, created_at)
     VALUES (?, ?, ?, 'enc', '2026-01-01')`,
    id,
    providerId,
    id,
  );
}

function addModelRow(
  providerId: string,
  modelId: string,
  context: number | null,
  maxOutput: number | null,
  enabled = 0,
): void {
  run(
    `INSERT INTO provider_models (id, provider_id, model_id, model_name, context_length, max_output_tokens, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, '2026-01-01')`,
    `pm-${providerId}-${modelId}`,
    providerId,
    modelId,
    modelId,
    context,
    maxOutput,
    enabled,
  );
}

function addMember(id: string, accountId: string, model: string): void {
  run(
    "INSERT OR IGNORE INTO combos (id, name, strategy, created_at) VALUES ('c1', 'c1', 'fallback', '2026-01-01')",
  );
  run(
    `INSERT INTO combo_members (id, combo_id, provider_account_id, model_name, priority)
     VALUES (?, 'c1', ?, ?, 0)`,
    id,
    accountId,
    model,
  );
}

/** A database as 0.16.1 left it, without any user data. */
function seedOldInstall(): void {
  migrateBelow(26);
  addProvider("builtin-kiro", "kiro", OLD_KIRO_URL);
  addProvider(
    "builtin-command-code",
    "command-code",
    "https://api.commandcode.ai",
  );
  for (const row of OLD_SEED) addModelRow(...row);
}

interface ModelRow {
  model_id: string;
  model_name: string;
  context_length: number | null;
  max_output_tokens: number | null;
  enabled: number;
}

const modelRow = (providerId: string, modelId: string) =>
  get<ModelRow>(
    "SELECT * FROM provider_models WHERE provider_id = ? AND model_id = ?",
    providerId,
    modelId,
  );

const setModel = (providerId: string, modelId: string, assignment: string) =>
  run(
    `UPDATE provider_models SET ${assignment} WHERE provider_id = ? AND model_id = ?`,
    providerId,
    modelId,
  );

describe("migration list", () => {
  test("ids are unique and no SQL comment contains a semicolon", () => {
    const ids = migrations.map((m) => m.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { sql } of migrations) {
      for (const line of sql.split("\n")) {
        if (line.trim().startsWith("--")) expect(line).not.toContain(";");
      }
    }
  });
});

describe("table rebuilds keep user data", () => {
  for (const start of [13, 23]) {
    test(`upgrading from before migration ${start}`, () => {
      migrateBelow(start);
      addProvider("builtin-kiro", "kiro", OLD_KIRO_URL);
      addAccount("acc", "builtin-kiro");
      addModelRow("builtin-kiro", "glm-5", 200000, 64000, 1);
      addMember("m1", "acc", "glm-5");
      run(
        `INSERT INTO usage_records (id, timestamp, provider_account_id, model, input_tokens, output_tokens, status, latency_ms)
         VALUES ('u1', '2026-01-01', 'acc', 'glm-5', 1, 1, 'success', 1)`,
      );

      runMigrations();

      expect(get("SELECT id FROM provider_accounts WHERE id = 'acc'")).toEqual({
        id: "acc",
      });
      expect(modelRow("builtin-kiro", "glm-5")?.enabled).toBe(1);
      expect(get("SELECT id FROM combo_members")).toEqual({ id: "m1" });
      expect(get("SELECT id FROM usage_records")).toEqual({ id: "u1" });
      expect(query("PRAGMA foreign_key_check")).toEqual([]);
      expect(get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
    });
  }

  test("a failing migration is rolled back and foreign keys come back on", () => {
    migrateBelow(26);
    addProvider("builtin-kiro", "kiro", OLD_KIRO_URL);

    expect(() =>
      applyMigrations([
        { id: 999, sql: "DROP TABLE providers; SELECT * FROM missing;" },
      ]),
    ).toThrow(/missing/);

    expect(get("SELECT id FROM providers WHERE id = 'builtin-kiro'")).toEqual({
      id: "builtin-kiro",
    });
    expect(get("SELECT id FROM _migrations WHERE id = 999")).toBeNull();
    expect(get("PRAGMA foreign_keys")).toEqual({ foreign_keys: 1 });
  });
});

describe("seeders", () => {
  test("a fresh database matches the provider configs and catalogs", () => {
    runMigrations();

    for (const config of CONFIGS) {
      expect(
        get(
          "SELECT base_url, prefix, is_builtin FROM providers WHERE id = ?",
          `builtin-${config.transport}`,
        ),
      ).toEqual({
        base_url: config.baseUrl,
        prefix: config.transport,
        is_builtin: 1,
      });
    }

    for (const [providerId, models] of Object.entries(CATALOGS)) {
      const rows = query<ModelRow>(
        "SELECT * FROM provider_models WHERE provider_id = ?",
        providerId,
      );
      expect(rows.map((r) => r.model_id).sort()).toEqual(
        models.map((m) => m.id).sort(),
      );
      expect(rows.every((r) => r.enabled === 0)).toBe(true);
    }
  });

  test("a custom provider holding a builtin name does not stop startup", () => {
    migrateBelow(7);
    run(
      `INSERT INTO providers (id, name, transport, base_url, is_builtin, prefix, created_at)
       VALUES ('custom', 'Qoder', 'openai', 'https://x.test/v1', 0, 'mine', '2026-01-01')`,
    );

    expect(() => runMigrations()).not.toThrow();
    expect(
      get("SELECT id FROM providers WHERE id = 'builtin-qoder'"),
    ).toBeNull();
    expect(modelRow("builtin-mimo", "mimo-v2.6-pro")).not.toBeNull();
  });
});

test("upgrading 0.16.1 keeps every enabled model and combo member usable", () => {
  seedOldInstall();
  run("UPDATE provider_models SET enabled = 1");
  for (const providerId of Object.keys(CATALOGS)) {
    addAccount(`acc-${providerId}`, providerId);
  }
  for (const [providerId, modelId] of OLD_SEED) {
    addMember(`${providerId}/${modelId}`, `acc-${providerId}`, modelId);
  }

  runMigrations();

  const members = query<{ id: string; enabled: number | null }>(
    `SELECT cm.id, pm.enabled FROM combo_members cm
     JOIN provider_accounts pa ON pa.id = cm.provider_account_id
     LEFT JOIN provider_models pm
       ON pm.provider_id = pa.provider_id AND pm.model_id = cm.model_name`,
  );
  expect(members).toHaveLength(OLD_SEED.length);
  expect(members.filter((m) => m.enabled !== 1)).toEqual([]);

  for (const { transport, baseUrl } of CONFIGS) {
    expect(
      get(
        "SELECT base_url FROM providers WHERE id = ?",
        `builtin-${transport}`,
      ),
    ).toEqual({ base_url: baseUrl });
  }
});

describe("026 builtin endpoints", () => {
  test("moves the old Kiro default to the Amazon Q host", () => {
    seedOldInstall();
    run(
      "UPDATE providers SET base_url = ? WHERE id = 'builtin-kiro'",
      `${OLD_KIRO_URL}/`,
    );
    addProvider("custom-kiro", "kiro", OLD_KIRO_URL);
    runMigrations();

    const url = (id: string) =>
      get<{ base_url: string }>(
        "SELECT base_url FROM providers WHERE id = ?",
        id,
      )?.base_url;
    expect(url("builtin-kiro")).toBe(NEW_KIRO_URL);
    expect(url("custom-kiro")).toBe(OLD_KIRO_URL);
  });

  test("keeps a customised builtin URL", () => {
    seedOldInstall();
    const custom = "https://q.eu-central-1.amazonaws.com";
    run("UPDATE providers SET base_url = ? WHERE id = 'builtin-kiro'", custom);
    runMigrations();
    expect(
      get("SELECT base_url FROM providers WHERE id = 'builtin-kiro'"),
    ).toEqual({ base_url: custom });
  });
});

describe("027 model catalogs", () => {
  test("an untouched install ends up with the limits in models.ts", () => {
    seedOldInstall();
    runMigrations();

    for (const [providerId, models] of Object.entries(CATALOGS)) {
      for (const model of models) {
        expect({
          id: model.id,
          ...get<Pick<ModelRow, "context_length" | "max_output_tokens">>(
            `SELECT context_length, max_output_tokens FROM provider_models
             WHERE provider_id = ? AND model_id = ?`,
            providerId,
            model.id,
          ),
        }).toEqual({
          id: model.id,
          context_length: model.contextLength ?? null,
          max_output_tokens: model.maxOutputTokens ?? null,
        });
      }
    }
    expect(
      get("SELECT COUNT(*) AS n FROM provider_models WHERE enabled = 1"),
    ).toEqual({ n: 0 });
  });

  test("keeps edited limits and the enabled state", () => {
    seedOldInstall();
    setModel(
      "builtin-kiro",
      "gpt-5.6-sol",
      "context_length = 111111, enabled = 1",
    );
    setModel(
      "builtin-command-code",
      "xiaomi/mimo-v2.5-pro",
      "context_length = 222222",
    );
    runMigrations();

    expect(modelRow("builtin-kiro", "gpt-5.6-sol")).toMatchObject({
      context_length: 111111,
      max_output_tokens: 64000,
      enabled: 1,
    });
    expect(
      modelRow("builtin-command-code", "xiaomi/mimo-v2.6-pro"),
    ).toMatchObject({ context_length: 222222, enabled: 0 });
  });

  test("replaces retired MiMo ids everywhere they are stored", () => {
    seedOldInstall();
    addProvider("custom", "openai", "https://x.test/v1");
    addModelRow("custom", "mimo-v2.5", null, null, 1);
    addAccount("mimo-acc", "builtin-mimo");
    addAccount("cc-acc", "builtin-command-code");
    addAccount("custom-acc", "custom");
    setModel("builtin-mimo", "mimo-v2-omni", "enabled = 1");
    setModel("builtin-command-code", "xiaomi/mimo-v2.5-pro", "enabled = 1");
    addMember("m1", "mimo-acc", "mimo-v2.5-pro");
    addMember("m2", "mimo-acc", "mimo-v2-omni");
    addMember("m3", "cc-acc", "xiaomi/mimo-v2.5-pro");
    addMember("m4", "custom-acc", "mimo-v2.5");
    const addKey = (id: string, allowed: string | null) =>
      run(
        "INSERT INTO api_keys (id, label, key_hash, created_at, allowed_models) VALUES (?, ?, 'h', '2026-01-01', ?)",
        id,
        id,
        allowed,
      );
    addKey(
      "prefixed",
      '["mimo/mimo-v2.5","mimo/mimo-v2.5-pro","command-code/xiaomi/mimo-v2.5-pro","kiro/glm-5"]',
    );
    addKey("bare", '["mimo-v2.5"]');
    addKey("other", '["mimo/mimo-v2.5-pro-custom"]');
    addKey("none", "[]");
    addKey("all", null);

    runMigrations();
    closeDb();
    runMigrations();

    expect(
      query<ModelRow>(
        "SELECT model_id, enabled FROM provider_models WHERE provider_id = 'builtin-mimo' AND model_id IN ('mimo-v2.5-pro', 'mimo-v2.5', 'mimo-v2-omni', 'mimo-v2-flash', 'mimo-v2.6-pro', 'mimo-v2.6-flash') ORDER BY model_id",
      ),
    ).toEqual([
      { model_id: "mimo-v2.6-flash", enabled: 1 },
      { model_id: "mimo-v2.6-pro", enabled: 0 },
    ] as ModelRow[]);
    expect(modelRow("builtin-command-code", "xiaomi/mimo-v2.5-pro")).toBeNull();
    expect(
      modelRow("builtin-command-code", "xiaomi/mimo-v2.6-pro")?.enabled,
    ).toBe(1);
    // Same id on a custom provider: not ours to rename.
    expect(modelRow("custom", "mimo-v2.5")?.enabled).toBe(1);

    expect(
      query("SELECT id, model_name FROM combo_members ORDER BY id"),
    ).toEqual([
      { id: "m1", model_name: "mimo-v2.6-pro" },
      { id: "m2", model_name: "mimo-v2.6-flash" },
      { id: "m3", model_name: "xiaomi/mimo-v2.6-pro" },
      { id: "m4", model_name: "mimo-v2.5" },
    ]);

    const allowed = (id: string) =>
      get<{ allowed_models: string | null }>(
        "SELECT allowed_models FROM api_keys WHERE id = ?",
        id,
      )?.allowed_models;
    expect(JSON.parse(allowed("prefixed") ?? "")).toEqual([
      "mimo/mimo-v2.6-flash",
      "mimo/mimo-v2.6-pro",
      "command-code/xiaomi/mimo-v2.6-pro",
      "kiro/glm-5",
    ]);
    expect(JSON.parse(allowed("bare") ?? "")).toEqual([
      "mimo-v2.5",
      "mimo-v2.6-flash",
    ]);
    expect(allowed("other")).toBe('["mimo/mimo-v2.5-pro-custom"]');
    expect(allowed("none")).toBe("[]");
    expect(allowed("all")).toBeNull();
  });

  test("merges into a successor the user already imported", () => {
    seedOldInstall();
    addModelRow("builtin-mimo", "mimo-v2.6-flash", 500000, 1000, 0);
    addModelRow("builtin-mimo", "mimo-v2.6-pro", 500000, 1000, 1);
    setModel("builtin-mimo", "mimo-v2.5", "enabled = 1");
    runMigrations();

    for (const id of ["mimo-v2.6-flash", "mimo-v2.6-pro"]) {
      expect(modelRow("builtin-mimo", id)).toMatchObject({
        context_length: 500000,
        max_output_tokens: 1000,
        enabled: 1,
      });
    }
  });
});

test("028 empties the thought signature cache", () => {
  migrateBelow(28);
  run(
    "INSERT INTO gemini_thought_signatures (key, signature, created_at, expires_at) VALUES ('token:call', 's', 1, 9999999999999)",
  );
  runMigrations();
  expect(query("SELECT * FROM gemini_thought_signatures")).toEqual([]);
});
