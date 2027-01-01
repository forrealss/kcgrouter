/**
 * Pi CLI tool — custom provider config at ~/.pi/agent/models.json, with the
 * active model set via ~/.pi/agent/settings.json (defaultProvider /
 * defaultModel). See https://pi.dev/docs/latest/models.
 *
 * Merge strategy: upsert `providers.kcgrouter` into models.json, preserve
 * all other providers and any field the user added to a model entry.
 */

import { existsSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { resolveModelLimits } from "./model-limits";
import {
  type CLIToolDefinition,
  commandExists,
  homedirPath,
  readJsonc,
  readJsoncRaw,
  type ToolApplyArgs,
  type ToolStatus,
  writeJson,
} from "./registry";

const PROVIDER_KEY = "kcgrouter";

interface PiModelEntry {
  id: string;
  input?: string[];
  contextWindow?: number;
  maxTokens?: number;
}

/**
 * Pi defaults an entry to text-only input with a 128000 / 16384 token budget.
 * Fields the user set by hand win, except the limits known from the registry.
 */
function buildModelEntry(id: string, previous?: PiModelEntry): PiModelEntry {
  const limits = resolveModelLimits(id);
  const entry: PiModelEntry = { input: ["text", "image"], ...previous, id };
  if (limits?.contextWindow) entry.contextWindow = limits.contextWindow;
  if (limits?.maxTokens) entry.maxTokens = limits.maxTokens;
  return entry;
}

interface PiProviderConfig {
  baseUrl?: string;
  api?: string;
  apiKey?: string;
  models?: PiModelEntry[];
}

/** Pi's own override for its agent directory, else ~/.pi/agent. */
function getAgentDir(): string {
  const override = (process.env.PI_CODING_AGENT_DIR ?? "")
    .trim()
    .replace(/^~(?=$|[\\/])/, homedirPath());
  // A relative path would resolve against the server's cwd, not Pi's.
  return isAbsolute(override) ? override : homedirPath(".pi", "agent");
}

function getModelsConfigPath(): string {
  return join(getAgentDir(), "models.json");
}

function getSettingsConfigPath(): string {
  return join(getAgentDir(), "settings.json");
}

function getConfigPath(): string {
  return getModelsConfigPath();
}

function isInstalled(): boolean {
  return commandExists("pi") || existsSync(getModelsConfigPath());
}

function read(): ToolStatus {
  const modelsConfig = readJsonc(getModelsConfigPath());
  const providers = (modelsConfig.providers ?? {}) as Record<string, unknown>;
  const provider = providers[PROVIDER_KEY] as PiProviderConfig | undefined;

  const models = (provider?.models ?? []).map((m) => m.id);

  const settings = readJsonc(getSettingsConfigPath());
  const activeModel =
    settings.defaultProvider === PROVIDER_KEY &&
    typeof settings.defaultModel === "string"
      ? settings.defaultModel
      : null;

  return {
    installed: isInstalled(),
    configured: !!provider,
    details: {
      baseUrl: provider?.baseUrl ?? null,
      apiKey: provider?.apiKey ?? null,
      models,
      activeModel,
    },
  };
}

function apply(args: ToolApplyArgs): void {
  const modelsPath = getModelsConfigPath();
  const rawModels = readJsoncRaw(modelsPath);
  const modelsConfig = readJsonc(modelsPath);

  // Guard: if the file has content but parsed to empty, it's likely broken
  // JSON. Don't write — we'd destroy other providers.
  if (
    rawModels &&
    rawModels.trim().length > 2 &&
    Object.keys(modelsConfig).length === 0
  ) {
    throw new Error(
      "Gagal parse config pi (syntax error?). Perbaiki file dulu: " +
        modelsPath,
    );
  }

  const providers = (modelsConfig.providers ?? {}) as Record<string, unknown>;
  const existing = (providers[PROVIDER_KEY] ?? {}) as PiProviderConfig;

  const nextProvider: PiProviderConfig = {
    ...existing,
    baseUrl: args.baseUrl,
    api: existing.api ?? "openai-completions",
    models: (args.models ?? []).map((id) =>
      buildModelEntry(
        id,
        existing.models?.find((m) => m.id === id),
      ),
    ),
  };

  // apiKey: only touch when explicitly sent — empty string clears the saved key.
  if (args.apiKey !== undefined) {
    if (args.apiKey) nextProvider.apiKey = args.apiKey;
    else delete nextProvider.apiKey;
  }

  providers[PROVIDER_KEY] = nextProvider;
  modelsConfig.providers = providers;
  writeJson(modelsPath, modelsConfig);

  // Set the startup default provider/model so Pi starts pointed at the
  // router. Only touched when at least one model is being configured.
  if (args.models && args.models.length > 0) {
    const settingsPath = getSettingsConfigPath();
    const rawSettings = readJsoncRaw(settingsPath);
    const settings = readJsonc(settingsPath);

    if (
      rawSettings &&
      rawSettings.trim().length > 2 &&
      Object.keys(settings).length === 0
    ) {
      throw new Error(
        "Gagal parse settings pi (syntax error?). Perbaiki file dulu: " +
          settingsPath,
      );
    }

    const active =
      args.activeModel && args.models.includes(args.activeModel)
        ? args.activeModel
        : args.models[0];

    settings.defaultProvider = PROVIDER_KEY;
    settings.defaultModel = active;
    writeJson(settingsPath, settings);
  }
}

function remove(): void {
  const modelsPath = getModelsConfigPath();
  const modelsConfig = readJsonc(modelsPath);
  const providers = (modelsConfig.providers ?? {}) as Record<string, unknown>;

  // Broken JSON reads as an empty config, which has nothing of ours in it.
  if (PROVIDER_KEY in providers) {
    delete providers[PROVIDER_KEY];
    if (Object.keys(providers).length === 0) delete modelsConfig.providers;
    writeJson(modelsPath, modelsConfig);
  }

  const settingsPath = getSettingsConfigPath();
  const settings = readJsonc(settingsPath);
  if (settings.defaultProvider === PROVIDER_KEY) {
    delete settings.defaultProvider;
    delete settings.defaultModel;
    writeJson(settingsPath, settings);
  }
}

export const piTool: CLIToolDefinition = {
  id: "pi",
  name: "Pi",
  icon: "/images/providers/pi.svg",
  darkIcon: "/images/providers/pi-dark.svg",
  description: "Pi Coding Agent CLI",
  form: {
    hideSubagentModel: true,
  },
  getConfigPath,
  isInstalled,
  read,
  apply,
  remove,
};
