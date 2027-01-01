/**
 * OpenCode CLI tool — global config in ~/.config/opencode/
 *
 * Merge strategy: upsert `provider.kcgrouter` into existing config,
 * preserve all other providers and settings, comments included.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { resolveModelLimits } from "./model-limits";
import {
  type CLIToolDefinition,
  commandExists,
  homedirPath,
  isJsoncObject,
  readJsonc,
  readJsoncRaw,
  type ToolApplyArgs,
  type ToolStatus,
  writeJsonc,
} from "./registry";

const PROVIDER_KEY = "kcgrouter";

/** OpenCode's built-in subagent. */
const SUBAGENT = "explore";
/** What earlier versions wrote, an agent OpenCode does not have. */
const LEGACY_SUBAGENT = "explorer";

function getConfigDir(): string {
  // Relative values would resolve against the server's cwd, not OpenCode's.
  const { OPENCODE_CONFIG_DIR = "", XDG_CONFIG_HOME = "" } = process.env;
  if (isAbsolute(OPENCODE_CONFIG_DIR)) return OPENCODE_CONFIG_DIR;
  return isAbsolute(XDG_CONFIG_HOME)
    ? join(XDG_CONFIG_HOME, "opencode")
    : homedirPath(".config", "opencode");
}

/** OpenCode merges opencode.jsonc over opencode.json, so an existing one wins. */
function getConfigPath(): string {
  const jsoncPath = join(getConfigDir(), "opencode.jsonc");
  return existsSync(jsoncPath) ? jsoncPath : getJsonPath();
}

function getJsonPath(): string {
  return join(getConfigDir(), "opencode.json");
}

/**
 * The config holding our provider. Earlier versions wrote opencode.json even
 * when an opencode.jsonc existed, so look there too.
 */
function readConfig(): Record<string, unknown> {
  const config = readJsonc(getConfigPath());
  if (getProvider(config)) return config;
  const json = readJsonc(getJsonPath());
  return getProvider(json) ? json : config;
}

interface OpenCodeProvider {
  npm?: string;
  options?: { baseURL?: string; apiKey?: string };
  models?: Record<string, Record<string, unknown>>;
}

function getProvider(
  config: Record<string, unknown>,
): OpenCodeProvider | undefined {
  const providers = config.provider as
    | Record<string, OpenCodeProvider>
    | undefined;
  return providers?.[PROVIDER_KEY];
}

type AgentMap = Record<string, Record<string, unknown> | undefined>;

/** The agent's routed model without our provider key, or null if not ours. */
function getAgentModel(
  config: Record<string, unknown>,
  name: string,
): string | null {
  const model = (config.agent as AgentMap | undefined)?.[name]?.model;
  return typeof model === "string" && model.startsWith(`${PROVIDER_KEY}/`)
    ? model.slice(PROVIDER_KEY.length + 1)
    : null;
}

/** Drop an agent's model if it is ours, and whatever that leaves empty. */
function clearAgentModel(config: Record<string, unknown>, name: string): void {
  if (getAgentModel(config, name) === null) return;
  const agents = config.agent as AgentMap;
  const agent = agents[name];
  delete agent?.model;
  if (agent && Object.keys(agent).length === 0) delete agents[name];
  if (Object.keys(agents).length === 0) delete config.agent;
}

function isInstalled(): boolean {
  return commandExists("opencode") || existsSync(getConfigPath());
}

function read(): ToolStatus {
  const config = readConfig();
  const provider = getProvider(config);
  const models = provider?.models ? Object.keys(provider.models) : [];

  return {
    installed: isInstalled(),
    configured: !!provider,
    details: {
      baseUrl: provider?.options?.baseURL ?? null,
      apiKey: provider?.options?.apiKey ?? null,
      models,
      activeModel:
        typeof config.model === "string" &&
        config.model.startsWith(`${PROVIDER_KEY}/`)
          ? config.model.replace(`${PROVIDER_KEY}/`, "")
          : null,
      subagentModel:
        getAgentModel(config, SUBAGENT) ??
        getAgentModel(config, LEGACY_SUBAGENT),
    },
  };
}

function apply(args: ToolApplyArgs): void {
  const configPath = getConfigPath();
  const raw = readJsoncRaw(configPath);
  const config = readJsonc(configPath);

  // Guard: don't write over broken JSONC (e.g. double commas), we'd destroy
  // other providers.
  if (raw?.trim() && !isJsoncObject(raw)) {
    throw new Error(
      "Gagal parse config opencode (syntax error?). Perbaiki file dulu: " +
        configPath,
    );
  }

  // Merge kcgrouter into provider — preserve all other providers
  const providers = (config.provider ?? {}) as Record<string, unknown>;
  const existing = getProvider(readConfig()) ?? {};

  // Key is the full "prefix/modelId" string. Hand-set fields are kept.
  const modelsObj: Record<string, unknown> = {};
  for (const m of args.models ?? []) {
    const entry: Record<string, unknown> = {
      name: m,
      modalities: { input: ["text", "image"], output: ["text"] },
      ...existing.models?.[m],
    };
    const limits = resolveModelLimits(m);
    if (limits?.contextWindow && limits.maxTokens) {
      entry.limit = {
        ...(entry.limit as Record<string, unknown> | undefined),
        context: limits.contextWindow,
        output: limits.maxTokens,
      };
    }
    modelsObj[m] = entry;
  }

  // apiKey: only touch when explicitly sent — empty string clears the saved key.
  const nextOptions: Record<string, unknown> = {
    ...existing.options,
    baseURL: args.baseUrl,
  };
  if (args.apiKey !== undefined) {
    if (args.apiKey) nextOptions.apiKey = args.apiKey;
    else delete nextOptions.apiKey;
  }

  providers[PROVIDER_KEY] = {
    ...existing,
    npm: existing.npm ?? "@ai-sdk/openai-compatible",
    options: nextOptions,
    models: modelsObj,
  };
  config.provider = providers;

  // Set active model — format: "kcgrouter/prefix/modelId"
  if (args.models && args.models.length > 0) {
    const active =
      args.activeModel && args.models.includes(args.activeModel)
        ? args.activeModel
        : args.models[0];
    config.model = `${PROVIDER_KEY}/${active}`;
  }

  // Subagent model: only touch when explicitly sent — empty string clears it.
  if (args.subagentModel !== undefined) {
    clearAgentModel(config, LEGACY_SUBAGENT);
    if (args.subagentModel) {
      const agents = (config.agent ?? {}) as AgentMap;
      agents[SUBAGENT] = {
        ...agents[SUBAGENT],
        model: `${PROVIDER_KEY}/${args.subagentModel}`,
      };
      config.agent = agents;
    } else {
      clearAgentModel(config, SUBAGENT);
    }
  }

  writeJsonc(configPath, config);

  // OpenCode merges both files, so deselected models would live on in the
  // copy an earlier version left in opencode.json.
  if (configPath !== getJsonPath()) removeFrom(getJsonPath());
}

function removeFrom(configPath: string): void {
  const config = readJsonc(configPath);
  if (!getProvider(config)) return;

  const providers = config.provider as Record<string, unknown>;
  delete providers[PROVIDER_KEY];
  if (Object.keys(providers).length === 0) delete config.provider;

  if (
    typeof config.model === "string" &&
    config.model.startsWith(`${PROVIDER_KEY}/`)
  ) {
    delete config.model;
  }

  clearAgentModel(config, SUBAGENT);
  clearAgentModel(config, LEGACY_SUBAGENT);

  writeJsonc(configPath, config);
}

function remove(): void {
  removeFrom(getConfigPath());
  removeFrom(getJsonPath());
}

export const opencodeTool: CLIToolDefinition = {
  id: "opencode",
  name: "OpenCode",
  icon: "/images/providers/opencode.svg",
  darkIcon: "/images/providers/opencode-dark.svg",
  description: "OpenCode AI Terminal Assistant",
  getConfigPath,
  isInstalled,
  read,
  apply,
  remove,
};
