import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { runMigrations } from "../../../db/migrations";
import {
  addModel,
  deleteModel,
  updateModelLimits,
} from "../../services/model-registry.service";
import { createProvider } from "../../services/provider-registry.service";
import { claudeTool } from "../claude";
import { coworkTool } from "../cowork";
import { opencodeTool } from "../opencode";
import { piTool } from "../pi";

// Isolate all home-dir writes from the real user home. Bun caches
// os.homedir() at process start, so set HOME at runtime doesn't work —
// mock the whole node:os module instead.
const tmpBase = process.env.TMPDIR ?? "/tmp";
var testHome: string;

mock.module("node:os", () => ({
  homedir: () => {
    testHome ??= mkdtempSync(join(tmpBase, "kcg-cli-tools-"));
    return testHome;
  },
  tmpdir: () => tmpBase,
}));

// These relocate the config files, so a value from the real shell would point
// the tests at the user's own config.
const CONFIG_DIR_VARS = [
  "OPENCODE_CONFIG_DIR",
  "XDG_CONFIG_HOME",
  "PI_CODING_AGENT_DIR",
] as const;
for (const name of CONFIG_DIR_VARS) delete process.env[name];

afterEach(() => {
  for (const name of CONFIG_DIR_VARS) delete process.env[name];
});

afterAll(() => {
  if (testHome) rmSync(testHome, { recursive: true, force: true });
});

function readJsonFile(p: string): Record<string, unknown> {
  return JSON.parse(readFileSync(p, "utf-8")) as Record<string, unknown>;
}

function writeFile(p: string, content: string): void {
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, content);
}

// Routed models with known limits, under the prefix "lim".
let limitsProviderId = "";
beforeAll(() => {
  runMigrations();
  const { id } = createProvider({
    name: "Limits Test Provider",
    transport: "openai",
    baseUrl: "https://api.example.com/v1",
    prefix: "lim",
  });
  limitsProviderId = id;
  addModel(id, "small", "Small", 200_000, 32_000);
  addModel(id, "medium", "Medium", 272_000, 64_000);
  addModel(id, "big", "Big", 1_000_000, 64_000);
  addModel(id, "claude-sonnet-4.5", "Claude", 100_000, 64_000);
});

const claudeConfigPath = () => join(testHome, ".claude", "settings.json");
const coworkConfigDir = () =>
  join(testHome, ".config", "Claude-3p", "configLibrary");

describe("claudeTool (Claude Code)", () => {
  test("read returns not-configured before any apply", () => {
    const status = claudeTool.read();
    expect(typeof status.installed).toBe("boolean");
    expect(status.configured).toBe(false);
  });

  test("apply writes env vars and strips /v1 from the base URL", () => {
    claudeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-test",
      models: ["cc/claude-sonnet-5", "cc/claude-opus-5"],
      activeModel: "cc/claude-sonnet-5",
    });

    const config = readJsonFile(claudeConfigPath());
    const env = config.env as Record<string, unknown>;
    // Claude Code appends /v1 itself — the base URL is the router root.
    expect(env.ANTHROPIC_BASE_URL).toBe("http://localhost:4000");
    expect(env.ANTHROPIC_AUTH_TOKEN).toBe("sk-test");
    expect(env.ANTHROPIC_MODEL).toBe("cc/claude-sonnet-5");
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("cc/claude-sonnet-5");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("cc/claude-opus-5");
  });

  test("read normalizes a legacy /v1 base URL stored in the config", () => {
    const config = readJsonFile(claudeConfigPath());
    (config.env as Record<string, unknown>).ANTHROPIC_BASE_URL =
      "http://localhost:4000/v1";
    writeFileSync(claudeConfigPath(), JSON.stringify(config, null, 2));
    expect(claudeTool.read().details?.baseUrl).toBe("http://localhost:4000");
  });

  test("read reflects the applied config", () => {
    const status = claudeTool.read();
    expect(status.configured).toBe(true);
    expect(status.details?.baseUrl).toBe("http://localhost:4000");
    expect(status.details?.apiKey).toBe("sk-test");
    expect(status.details?.activeModel).toBe("cc/claude-sonnet-5");
    const models = status.details?.models as string[];
    expect(models).toContain("cc/claude-sonnet-5");
    expect(models).toContain("cc/claude-opus-5");
  });

  test("re-apply rebuilds role slots and drops stale models", () => {
    claudeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models: ["cc/claude-haiku-4-5-20251001"],
      activeModel: "cc/claude-haiku-4-5-20251001",
    });

    const env = readJsonFile(claudeConfigPath()).env as Record<string, unknown>;
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBe(
      "cc/claude-haiku-4-5-20251001",
    );
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
  });

  test("apply writes role slots verbatim from the roleSlots payload", () => {
    claudeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-test",
      roleSlots: {
        ANTHROPIC_DEFAULT_SONNET_MODEL: "cc/claude-sonnet-5",
        ANTHROPIC_DEFAULT_OPUS_MODEL: "cc/claude-opus-5",
      },
    });

    const env = readJsonFile(claudeConfigPath()).env as Record<string, unknown>;
    expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("cc/claude-sonnet-5");
    expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("cc/claude-opus-5");
    // Empty slots are dropped, not left stale.
    expect(env.ANTHROPIC_DEFAULT_HAIKU_MODEL).toBeUndefined();
    expect(env.ANTHROPIC_DEFAULT_FABLE_MODEL).toBeUndefined();
    // Generic ANTHROPIC_MODEL from a previous apply is cleared.
    expect(env.ANTHROPIC_MODEL).toBeUndefined();
  });

  test("read exposes roleSlots keyed by env key", () => {
    const status = claudeTool.read();
    const roleSlots = status.details?.roleSlots as Record<string, string>;
    expect(roleSlots.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("cc/claude-sonnet-5");
    expect(roleSlots.ANTHROPIC_DEFAULT_OPUS_MODEL).toBe("cc/claude-opus-5");
  });

  test("remove deletes managed env vars but keeps unrelated settings", () => {
    // Add an unrelated key first, then reset.
    const config = readJsonFile(claudeConfigPath());
    config.extraSetting = true;
    writeFileSync(claudeConfigPath(), JSON.stringify(config, null, 2));

    claudeTool.remove();

    const after = readJsonFile(claudeConfigPath());
    expect(after.extraSetting).toBe(true);
    const env = (after.env ?? {}) as Record<string, unknown>;
    expect(env.ANTHROPIC_BASE_URL).toBeUndefined();
    expect(env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
    expect(claudeTool.read().configured).toBe(false);
  });

  test("role slots do not advertise a default that nothing applies", () => {
    for (const slot of claudeTool.form?.roleSlots ?? []) {
      expect(Object.keys(slot).sort()).toEqual(["envKey", "label"]);
    }
  });
});

describe("claudeTool context window", () => {
  const KEY = "CLAUDE_CODE_MAX_CONTEXT_TOKENS";
  const FABLE = "ANTHROPIC_DEFAULT_FABLE_MODEL";
  const OPUS = "ANTHROPIC_DEFAULT_OPUS_MODEL";
  const SONNET = "ANTHROPIC_DEFAULT_SONNET_MODEL";
  const HAIKU = "ANTHROPIC_DEFAULT_HAIKU_MODEL";
  const baseUrl = "http://localhost:4000";

  const env = () =>
    (readJsonFile(claudeConfigPath()).env ?? {}) as Record<string, unknown>;
  const applySlots = (roleSlots: Record<string, string>) => {
    claudeTool.apply({ baseUrl, roleSlots });
    return env()[KEY];
  };

  test("writes the smallest window of the configured roles", () => {
    writeFile(claudeConfigPath(), "{}");
    expect(applySlots({ [OPUS]: "lim/medium" })).toBe("272000");
    expect(applySlots({ [OPUS]: "lim/medium", [SONNET]: "lim/small" })).toBe(
      "200000",
    );
    // Haiku only counts on its own.
    expect(applySlots({ [OPUS]: "lim/medium", [HAIKU]: "lim/small" })).toBe(
      "272000",
    );
    expect(applySlots({ [HAIKU]: "lim/small" })).toBe("200000");
  });

  test("clears its own value when no limit applies", () => {
    for (const model of ["lim/big", "my-combo", "lim/unknown"]) {
      expect(applySlots({ [OPUS]: "lim/small" })).toBe("200000");
      expect(applySlots({ [OPUS]: model })).toBeUndefined();
    }
  });

  test("ignores ids Claude Code recognises", () => {
    expect(
      applySlots({ [FABLE]: "lim/claude-sonnet-4.5", [OPUS]: "lim/small" }),
    ).toBe("200000");
    expect(applySlots({ [OPUS]: "lim/claude-sonnet-4.5" })).toBeUndefined();
  });

  test("uses the active model of the generic payload", () => {
    claudeTool.apply({
      baseUrl,
      models: ["lim/small", "lim/medium"],
      activeModel: "lim/medium",
    });
    expect(env()[KEY]).toBe("272000");
    claudeTool.remove();
    expect(env()[KEY]).toBeUndefined();
  });

  test("keeps a value the user set", () => {
    writeFile(claudeConfigPath(), JSON.stringify({ env: { [KEY]: "150000" } }));
    expect(applySlots({ [OPUS]: "lim/small" })).toBe("150000");
    expect(applySlots({ [OPUS]: "lim/big" })).toBe("150000");
    claudeTool.remove();
    expect(env()).toEqual({ [KEY]: "150000" });
  });

  test("still owns its value after the model's limit changes", () => {
    writeFile(claudeConfigPath(), "{}");
    const { id } = addModel(limitsProviderId, "moving", "M", 200_000, 32_000);
    expect(applySlots({ [OPUS]: "lim/moving" })).toBe("200000");
    updateModelLimits(id, { contextLength: 64_000 });
    expect(applySlots({ [OPUS]: "lim/moving" })).toBe("64000");
    deleteModel(id);
    claudeTool.remove();
    expect(readJsonFile(claudeConfigPath())).toEqual({});
  });

  test("remove leaves a broken or foreign config alone", () => {
    for (const text of ['{ "hooks": {} "env": {} }', '{"env":{"A":"1"}}']) {
      writeFile(claudeConfigPath(), text);
      claudeTool.remove();
      expect(readFileSync(claudeConfigPath(), "utf-8")).toBe(text);
    }
  });
});

describe("coworkTool (Claude Cowork)", () => {
  test("isInstalled reflects the isolated home state", () => {
    expect(typeof coworkTool.isInstalled()).toBe("boolean");
  });

  test("apply requires an api key", () => {
    expect(() =>
      coworkTool.apply({
        baseUrl: "http://localhost:4000/v1",
        models: ["cc/x"],
      }),
    ).toThrow(/API key/);
  });

  test("apply requires at least one model", () => {
    expect(() =>
      coworkTool.apply({
        baseUrl: "http://localhost:4000/v1",
        apiKey: "sk-test",
        models: [],
      }),
    ).toThrow(/minimal satu model/);
  });

  test("apply writes meta + config into configLibrary", () => {
    coworkTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-test",
      models: ["cc/claude-sonnet-5", "cc/claude-haiku-4-5-20251001"],
    });

    const metaPath = join(coworkConfigDir(), "_meta.json");
    expect(existsSync(metaPath)).toBe(true);
    const meta = readJsonFile(metaPath);
    const appliedId = meta.appliedId as string;
    expect(typeof appliedId).toBe("string");
    expect(meta.entries).toEqual([{ id: appliedId, name: "Default" }]);

    const cfgPath = join(coworkConfigDir(), `${appliedId}.json`);
    expect(existsSync(cfgPath)).toBe(true);
    const cfg = readJsonFile(cfgPath);
    expect(cfg.inferenceProvider).toBe("gateway");
    // Cowork appends /v1 itself — the base URL is the router root.
    expect(cfg.inferenceGatewayBaseUrl).toBe("http://localhost:4000");
    expect(cfg.inferenceGatewayApiKey).toBe("sk-test");
    expect(cfg.inferenceModels).toEqual([
      { name: "cc/claude-sonnet-5" },
      { name: "cc/claude-haiku-4-5-20251001" },
    ]);
  });

  test("apply bootstraps 3p deployment mode in the 1p config", () => {
    const onePConfig = join(
      testHome,
      ".config",
      "Claude",
      "claude_desktop_config.json",
    );
    expect(existsSync(onePConfig)).toBe(true);
    expect(readJsonFile(onePConfig).deploymentMode).toBe("3p");
  });

  test("read reflects the applied cowork config", () => {
    const status = coworkTool.read();
    expect(status.installed).toBe(true);
    expect(status.configured).toBe(true);
    expect(status.details?.baseUrl).toBe("http://localhost:4000");
    expect(status.details?.apiKey).toBe("sk-test");
    const models = status.details?.models as string[];
    expect(models).toContain("cc/claude-sonnet-5");
    expect(models).toContain("cc/claude-haiku-4-5-20251001");
  });

  test("remove resets the config file", () => {
    coworkTool.remove();
    const status = coworkTool.read();
    expect(status.configured).toBe(false);
  });
});

describe("opencodeTool (OpenCode)", () => {
  const configPath = () =>
    join(testHome, ".config", "opencode", "opencode.json");

  test("read exposes apiKey and subagentModel from the saved config", () => {
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-opencode",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
      subagentModel: "cc/claude-haiku-4-5-20251001",
    });

    const status = opencodeTool.read();
    expect(status.configured).toBe(true);
    expect(status.details?.baseUrl).toBe("http://localhost:4000/v1");
    expect(status.details?.apiKey).toBe("sk-opencode");
    expect(status.details?.activeModel).toBe("cc/claude-sonnet-5");
    expect(status.details?.subagentModel).toBe("cc/claude-haiku-4-5-20251001");

    const config = readJsonFile(configPath());
    // `explore` is OpenCode's built-in subagent.
    expect(config.agent).toEqual({
      explore: { model: "kcgrouter/cc/claude-haiku-4-5-20251001" },
    });
  });

  test("read reports no subagent when only base config is set", () => {
    opencodeTool.remove();
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
    });

    const status = opencodeTool.read();
    expect(status.details?.apiKey).toBeNull();
    expect(status.details?.subagentModel).toBeNull();
  });

  test("re-apply without subagent clears a previously saved one", () => {
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
      subagentModel: "cc/claude-haiku-4-5-20251001",
    });
    expect(opencodeTool.read().details?.subagentModel).toBe(
      "cc/claude-haiku-4-5-20251001",
    );

    // Empty string (user cleared the field) removes it.
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
      subagentModel: "",
    });
    expect(opencodeTool.read().details?.subagentModel).toBeNull();
  });

  test("re-apply with empty apiKey clears a previously saved one", () => {
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-temp",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
    });
    expect(opencodeTool.read().details?.apiKey).toBe("sk-temp");

    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
    });
    expect(opencodeTool.read().details?.apiKey).toBeNull();
  });

  const applyModels = (models: string[], subagentModel?: string) =>
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models,
      subagentModel,
    });
  const writeConfig = (config: unknown) =>
    writeFile(configPath(), JSON.stringify(config));
  const savedModels = (p = configPath()) =>
    (
      readJsonFile(p).provider as {
        kcgrouter: { models: Record<string, Record<string, unknown>> };
      }
    ).kcgrouter.models;

  test("moves the subagent model from the old explorer entry", () => {
    applyModels(["lim/big"]);
    const config = readJsonFile(configPath());
    writeConfig({
      ...config,
      agent: { explorer: { model: "kcgrouter/lim/small" } },
    });
    expect(opencodeTool.read().details?.subagentModel).toBe("lim/small");

    applyModels(["lim/big"], "lim/small");
    expect(readJsonFile(configPath()).agent).toEqual({
      explore: { model: "kcgrouter/lim/small" },
    });
  });

  test("keeps the user's own agent settings", () => {
    writeConfig({
      agent: {
        explorer: { model: "kcgrouter/lim/small", description: "mine" },
        explore: { model: "openai/gpt", temperature: 0.1 },
      },
    });
    // An empty subagent field must not clear a model that is not ours.
    applyModels(["lim/big"], "");
    expect(readJsonFile(configPath()).agent).toEqual({
      explorer: { description: "mine" },
      explore: { model: "openai/gpt", temperature: 0.1 },
    });

    applyModels(["lim/big"], "lim/small");
    opencodeTool.remove();
    expect(readJsonFile(configPath())).toEqual({
      agent: {
        explorer: { description: "mine" },
        explore: { temperature: 0.1 },
      },
    });
  });

  test("writes known limits and keeps hand-set model fields", () => {
    writeConfig({
      provider: {
        kcgrouter: {
          models: {
            "lim/small": {
              name: "lim/small",
              modalities: { input: ["text"], output: ["text"] },
              variants: { high: {} },
            },
            "lim/medium": { name: "lim/medium" },
          },
        },
      },
    });
    applyModels(["lim/small", "lim/unknown"]);

    expect(savedModels()).toEqual({
      "lim/small": {
        name: "lim/small",
        modalities: { input: ["text"], output: ["text"] },
        variants: { high: {} },
        limit: { context: 200_000, output: 32_000 },
      },
      "lim/unknown": {
        name: "lim/unknown",
        modalities: { input: ["text", "image"], output: ["text"] },
      },
    });
  });

  test("updates an existing opencode.jsonc and keeps its comments", () => {
    const dir = join(testHome, "opencode-jsonc");
    process.env.OPENCODE_CONFIG_DIR = dir;
    const jsoncPath = join(dir, "opencode.jsonc");
    writeFile(
      jsoncPath,
      `{
  // my theme
  "theme": "dark",
  "provider": {
    // local models
    "ollama": { "npm": "x", },
  },
}
`,
    );
    applyModels(["lim/big"]);

    expect(opencodeTool.getConfigPath()).toBe(jsoncPath);
    expect(existsSync(join(dir, "opencode.json"))).toBe(false);
    const text = readFileSync(jsoncPath, "utf-8");
    expect(text).toContain("// my theme");
    expect(text).toContain("// local models");
    const status = opencodeTool.read();
    expect(status.configured).toBe(true);
    expect(status.details?.activeModel).toBe("lim/big");

    opencodeTool.remove();
    const after = readFileSync(jsoncPath, "utf-8");
    expect(after).toContain("// local models");
    expect(after).not.toContain("kcgrouter");
  });

  test("remove keeps the comments around its entry", () => {
    const entry = '"kcgrouter": { "models": {} }';
    for (const [before, after] of [
      [
        `{\n  "provider": {\n    ${entry}, // my ollama\n    "ollama": {}\n  }\n}\n`,
        `{\n  "provider": {\n     // my ollama\n    "ollama": {}\n  }\n}\n`,
      ],
      [
        `{\n  "provider": {\n    "ollama": {}, // do not delete\n    ${entry}\n  }\n}\n`,
        `{\n  "provider": {\n    "ollama": {} // do not delete\n  }\n}\n`,
      ],
      [
        `{\n  // top comment\n  "provider": { ${entry} },\n  "theme": "x"\n}\n`,
        `{\n  // top comment\n  "theme": "x"\n}\n`,
      ],
    ] as const) {
      writeFile(configPath(), before);
      opencodeTool.remove();
      expect(readFileSync(configPath(), "utf-8")).toBe(after);
    }
  });

  test("removing the only entry next to a trailing comma stays valid", () => {
    writeFile(
      configPath(),
      '{ "agent": { "explore": { "model": "kcgrouter/lim/big", }, }, "provider": { "kcgrouter": { "models": {}, }, }, }',
    );
    opencodeTool.remove();
    expect(readJsonFile(configPath())).toEqual({});
  });

  test("refuses to write over a broken config", () => {
    writeFile(configPath(), '{ "theme": "dark",, }');
    expect(() => applyModels(["lim/big"])).toThrow(/syntax error/);
    opencodeTool.remove();
    expect(readFileSync(configPath(), "utf-8")).toBe('{ "theme": "dark",, }');
    writeFile(configPath(), "{}");
  });

  test("moves an entry from opencode.json once opencode.jsonc exists", () => {
    const dir = join(testHome, "opencode-both");
    process.env.OPENCODE_CONFIG_DIR = dir;
    const jsonPath = join(dir, "opencode.json");
    opencodeTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-old",
      models: ["lim/small"],
    });
    expect(existsSync(jsonPath)).toBe(true);
    writeFile(join(dir, "opencode.jsonc"), "{}");
    expect(opencodeTool.read().details?.models).toEqual(["lim/small"]);

    applyModels(["lim/big"]);
    expect(readJsonFile(jsonPath)).toEqual({});
    expect(opencodeTool.read().details).toMatchObject({
      apiKey: "sk-old",
      models: ["lim/big"],
    });
  });

  test("honours XDG_CONFIG_HOME and ignores relative overrides", () => {
    process.env.XDG_CONFIG_HOME = join(testHome, "xdg");
    expect(opencodeTool.getConfigPath()).toBe(
      join(testHome, "xdg", "opencode", "opencode.json"),
    );
    process.env.XDG_CONFIG_HOME = "relative";
    process.env.OPENCODE_CONFIG_DIR = "relative";
    expect(opencodeTool.getConfigPath()).toBe(configPath());
  });
});

describe("piTool (Pi)", () => {
  const modelsConfigPath = () => join(testHome, ".pi", "agent", "models.json");
  const settingsConfigPath = () =>
    join(testHome, ".pi", "agent", "settings.json");

  test("read returns not-configured before any apply", () => {
    const status = piTool.read();
    expect(typeof status.installed).toBe("boolean");
    expect(status.configured).toBe(false);
  });

  test("apply writes provider config into models.json and sets defaults", () => {
    piTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "sk-test",
      models: ["cc/claude-sonnet-5", "cc/claude-opus-5"],
      activeModel: "cc/claude-sonnet-5",
    });

    const modelsConfig = readJsonFile(modelsConfigPath());
    const providers = modelsConfig.providers as Record<string, unknown>;
    const provider = providers.kcgrouter as Record<string, unknown>;
    expect(provider.baseUrl).toBe("http://localhost:4000/v1");
    expect(provider.api).toBe("openai-completions");
    expect(provider.apiKey).toBe("sk-test");
    // No matching DB provider/model exists yet in this isolated test env,
    // so no limits are written (Pi's own defaults apply).
    expect(provider.models).toEqual([
      { id: "cc/claude-sonnet-5", input: ["text", "image"] },
      { id: "cc/claude-opus-5", input: ["text", "image"] },
    ]);

    const settings = readJsonFile(settingsConfigPath());
    expect(settings.defaultProvider).toBe("kcgrouter");
    expect(settings.defaultModel).toBe("cc/claude-sonnet-5");
  });

  test("read reflects the applied config", () => {
    const status = piTool.read();
    expect(status.configured).toBe(true);
    expect(status.details?.baseUrl).toBe("http://localhost:4000/v1");
    expect(status.details?.apiKey).toBe("sk-test");
    expect(status.details?.activeModel).toBe("cc/claude-sonnet-5");
    const models = status.details?.models as string[];
    expect(models).toContain("cc/claude-sonnet-5");
    expect(models).toContain("cc/claude-opus-5");
  });

  test("re-apply with empty apiKey clears a previously saved one", () => {
    piTool.apply({
      baseUrl: "http://localhost:4000/v1",
      apiKey: "",
      models: ["cc/claude-sonnet-5"],
      activeModel: "cc/claude-sonnet-5",
    });
    expect(piTool.read().details?.apiKey).toBeNull();
  });

  test("remove deletes the provider and clears defaults but keeps unrelated settings", () => {
    const settings = readJsonFile(settingsConfigPath());
    settings.theme = "dark";
    writeFileSync(settingsConfigPath(), JSON.stringify(settings, null, 2));

    piTool.remove();

    const status = piTool.read();
    expect(status.configured).toBe(false);
    expect(status.details?.activeModel).toBeNull();

    const afterSettings = readJsonFile(settingsConfigPath());
    expect(afterSettings.theme).toBe("dark");
    expect(afterSettings.defaultProvider).toBeUndefined();
    expect(afterSettings.defaultModel).toBeUndefined();
  });

  test("remove leaves a broken config alone", () => {
    const text = '{ "providers": { "ollama": {} "x": {} } }';
    writeFile(modelsConfigPath(), text);
    piTool.remove();
    expect(readFileSync(modelsConfigPath(), "utf-8")).toBe(text);
    writeFile(modelsConfigPath(), "{}");
  });

  test("apply enriches models with real contextWindow/maxTokens from the DB", () => {
    const provider = createProvider({
      name: "Pi Test Provider",
      transport: "openai",
      baseUrl: "https://api.example.com/v1",
      prefix: "pitest",
    });
    addModel(
      provider.id,
      "big-context-model",
      "Big Context Model",
      1_000_000,
      64_000,
    );

    piTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models: ["pitest/big-context-model"],
      activeModel: "pitest/big-context-model",
    });

    const modelsConfig = readJsonFile(modelsConfigPath());
    const providers = modelsConfig.providers as Record<string, unknown>;
    const kcgrouterProvider = providers.kcgrouter as Record<string, unknown>;
    expect(kcgrouterProvider.models).toEqual([
      {
        id: "pitest/big-context-model",
        input: ["text", "image"],
        contextWindow: 1_000_000,
        maxTokens: 64_000,
      },
    ]);
  });

  test("re-apply keeps hand-set model fields and refreshes the limits", () => {
    const custom = {
      id: "lim/small",
      name: "My model",
      input: ["text"],
      thinkingLevelMap: { high: "max" },
    };
    writeFile(
      modelsConfigPath(),
      JSON.stringify({
        providers: { kcgrouter: { models: [{ ...custom, contextWindow: 1 }] } },
      }),
    );
    piTool.apply({
      baseUrl: "http://localhost:4000/v1",
      models: ["lim/small"],
    });

    const { providers } = readJsonFile(modelsConfigPath()) as {
      providers: { kcgrouter: { models: unknown[] } };
    };
    expect(providers.kcgrouter.models).toEqual([
      { ...custom, contextWindow: 200_000, maxTokens: 32_000 },
    ]);
  });

  test("PI_CODING_AGENT_DIR moves both files", () => {
    process.env.PI_CODING_AGENT_DIR = "~/pi-alt";
    piTool.apply({ baseUrl: "http://localhost:4000/v1", models: ["lim/big"] });
    expect(existsSync(join(testHome, "pi-alt", "models.json"))).toBe(true);
    expect(existsSync(join(testHome, "pi-alt", "settings.json"))).toBe(true);

    process.env.PI_CODING_AGENT_DIR = "relative";
    expect(piTool.getConfigPath()).toBe(modelsConfigPath());
  });
});
