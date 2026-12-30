import { antigravityConfig } from "../../server/providers/antigravity/config";
import { commandCodeConfig } from "../../server/providers/command-code/config";
import { kiroConfig } from "../../server/providers/kiro/config";
import { mimoConfig } from "../../server/providers/mimo/config";
import { qoderConfig } from "../../server/providers/qoder/config";
import { run } from "../client";

const builtins = [
  { name: "Kiro AI", config: kiroConfig },
  { name: "Command Code", config: commandCodeConfig },
  { name: "Xiaomi MiMo", config: mimoConfig },
  { name: "Qoder", config: qoderConfig },
  { name: "Google Antigravity", config: antigravityConfig },
];

/**
 * Only inserts missing rows. A changed `baseUrl` in a config.ts also needs a
 * migration to reach existing installs (see 026).
 */
export function seed(): void {
  for (const { name, config } of builtins) {
    run(
      `INSERT OR IGNORE INTO providers (id, name, transport, base_url, is_builtin, prefix, created_at)
       VALUES (?, ?, ?, ?, 1, ?, datetime('now'))`,
      `builtin-${config.transport}`,
      name,
      config.transport,
      config.baseUrl,
      config.transport,
    );
  }
}
