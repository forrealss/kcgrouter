import { get, getDb } from "./client";
import * as m001 from "./migrations/001_create_initial_tables";
import * as m002 from "./migrations/002_create_token_saver_stats";
import * as m003 from "./migrations/003_recreate_providers";
import * as m004 from "./migrations/004_add_provider_prefix";
import * as m005 from "./migrations/005_create_provider_models";
import * as m006 from "./migrations/006_add_usage_payloads";
import * as m007 from "./migrations/007_add_mimo_provider";
import * as m008 from "./migrations/008_add_caveman_ponytail";
import * as m009 from "./migrations/009_add_api_key_enc";
import * as m010 from "./migrations/010_purge_revoked_api_keys";
import * as m011 from "./migrations/011_add_request_logs_and_last_error";
import * as m012 from "./migrations/012_remove_quota_reset";
import * as m013 from "./migrations/013_add_qoder_provider";
import * as m014 from "./migrations/014_link_request_logs_to_usage";
import * as m015 from "./migrations/015_add_account_cooldown";
import * as m016 from "./migrations/016_add_request_log_retries";
import * as m017 from "./migrations/017_add_provider_retry_config";
import * as m018 from "./migrations/018_add_usage_sort_indexes";
import * as m019 from "./migrations/019_add_api_key_restrictions";
import * as m020 from "./migrations/020_add_api_key_sha256";
import * as m021 from "./migrations/021_add_account_enabled_and_order";
import * as m022 from "./migrations/022_add_oauth_fields";
import * as m023 from "./migrations/023_add_antigravity_provider";
import * as m024 from "./migrations/024_create_thought_signatures";
import * as m025 from "./migrations/025_create_webauthn_credentials";
import * as m026 from "./migrations/026_refresh_builtin_endpoints";
import * as m027 from "./migrations/027_refresh_model_catalogs";
import * as m028 from "./migrations/028_clear_thought_signatures";
import * as s001 from "./seeders/001_seed_builtin_providers";
import * as s002 from "./seeders/002_seed_default_app_settings";
import * as s003 from "./seeders/003_seed_provider_models";
import * as s004 from "./seeders/004_seed_token_saver_stats";
import * as s005 from "./seeders/005_backfill_api_key_sha256";

interface MigrationRow {
  id: number;
  applied_at: string;
}

interface MigrationModule {
  id: number;
  sql: string;
}

interface SeederModule {
  seed: () => void;
}

export const migrations: MigrationModule[] = [
  m001,
  m002,
  m003,
  m004,
  m005,
  m006,
  m007,
  m008,
  m009,
  m010,
  m011,
  m012,
  m013,
  m014,
  m015,
  m016,
  m017,
  m018,
  m019,
  m020,
  m021,
  m022,
  m023,
  m024,
  m025,
  m026,
  m027,
  m028,
].sort((a, b) => a.id - b.id);

const seeders: SeederModule[] = [s001, s002, s003, s004, s005];

export { DEFAULT_PASSWORD } from "./seeders/002_seed_default_app_settings";

function ensureMigrationsTable(): void {
  getDb().exec(`
    CREATE TABLE IF NOT EXISTS _migrations (
      id INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
}

function applyMigration(migration: MigrationModule): void {
  // Split into individual statements so ALTER TABLE failures (e.g. duplicate
  // column from a backfilled migration 001) don't block the rest.
  const statements = migration.sql
    .split(";")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  for (const stmt of statements) {
    try {
      getDb().exec(stmt);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("duplicate column")) continue;
      throw err;
    }
  }
  getDb().run("INSERT INTO _migrations (id, applied_at) VALUES (?, ?)", [
    migration.id,
    new Date().toISOString(),
  ]);
}

export function applyMigrations(list: MigrationModule[] = migrations): void {
  ensureMigrationsTable();

  // Some migrations rebuild `providers` with DROP TABLE. With foreign keys on,
  // that deletes every row and cascades to accounts, models, combo members and
  // usage. The pragma is a no-op inside a transaction, so it is set out here.
  getDb().exec("PRAGMA foreign_keys = OFF");
  try {
    for (const migration of list) {
      const applied = get<MigrationRow>(
        "SELECT id FROM _migrations WHERE id = ?",
        migration.id,
      );
      if (applied) continue;
      getDb().transaction(() => applyMigration(migration))();
      console.log(`Migration ${migration.id} applied`);
    }
  } finally {
    getDb().exec("PRAGMA foreign_keys = ON");
  }
}

export function runMigrations(): void {
  applyMigrations();

  for (const seeder of seeders) {
    seeder.seed();
  }
}
