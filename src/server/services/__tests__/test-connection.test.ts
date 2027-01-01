import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { get, run } from "../../../db/client";
import { runMigrations } from "../../../db/migrations";
import type { ProviderTransport } from "../../../db/schema";
import { ANTIGRAVITY_USER_AGENT } from "../../providers/antigravity/config";
import { providersRoutes } from "../../routes/providers.routes";
import { addModel, enableModel } from "../model-registry.service";
import {
  addAccount,
  createProvider,
  getAccount,
} from "../provider-registry.service";
import { testConnection, testModel } from "../test-connection.service";

interface Call {
  url: string;
  headers: Headers;
  body: Record<string, unknown>;
}

const originalFetch = globalThis.fetch;
let calls: Call[] = [];

function stubFetch(handler: (url: string) => Response): void {
  calls = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const raw = String(init?.body ?? "");
    calls.push({
      url,
      headers: new Headers(init?.headers),
      body: raw.startsWith("{") ? JSON.parse(raw) : {},
    });
    return handler(url);
  }) as typeof fetch;
}

const json = (body: unknown, status = 200) => Response.json(body, { status });

const chatAnswer = json.bind(null, {
  choices: [{ message: { content: "OK" }, finish_reason: "stop" }],
});

beforeAll(() => {
  runMigrations();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

let count = 0;
function setup(
  transport: ProviderTransport,
  baseUrl: string,
  apiKey = `key-${count}`,
): { providerId: string; accountId: string } {
  count += 1;
  const provider = createProvider({
    name: `TestConnection ${count}`,
    transport,
    baseUrl,
    prefix: `tc-${count}`,
  });
  const account = addAccount(provider.id, { label: "a", apiKey });
  return { providerId: provider.id, accountId: account.id };
}

describe("probe model", () => {
  const answer = () =>
    json({ content: [{ type: "text", text: "OK" }], stop_reason: "end_turn" });

  test("custom provider: enabled model, then a disabled one, then the default", async () => {
    const { providerId, accountId } = setup(
      "anthropic",
      "https://host.test/v1",
    );
    const probed = async () => {
      stubFetch(answer);
      expect(await testConnection(accountId)).toMatchObject({ status: "ok" });
      return calls[0]?.body.model;
    };

    expect(await probed()).toBe("claude-haiku-5-5");
    addModel(providerId, "host-a", "A");
    const b = addModel(providerId, "host-b", "B");
    expect(await probed()).toBe("host-a");
    enableModel(b.id);
    expect(await probed()).toBe("host-b");
  });

  test("a builtin provider skips its disabled seed rows", async () => {
    const account = addAccount("builtin-mimo", { label: "m", apiKey: "k" });
    stubFetch((url) =>
      url.endsWith("/models") ? json({}, 404) : chatAnswer(),
    );
    expect((await testConnection(account.id)).status).toBe("ok");
    expect(calls[1]?.body.model).toBe("mimo-v2.6-flash");
    // Sent through the MiMo adapter, not the OpenAI one.
    expect(calls[1]?.body.max_completion_tokens).toBe(1);
  });
});

describe("Command Code connection", () => {
  const upgrade = {
    error: { code: "upgrade_required", message: "Your plan has no API access" },
  };

  test.each([
    [200, undefined, undefined],
    [429, undefined, undefined],
    [401, "Invalid API key", "auth"],
    [403, "Your plan has no API access", "auth"],
    [400, "Your plan has no API access", "request"],
  ] as const)("HTTP %i", async (status, error, kind) => {
    const { accountId } = setup("command-code", "https://cc.test/");
    stubFetch(() => (status === 200 ? chatAnswer() : json(upgrade, status)));

    const result = await testConnection(accountId);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe("https://cc.test/provider/v1/chat/completions");
    expect(calls[0]?.headers.get("commandcode-session-id")).toBeTruthy();
    expect(calls[0]?.body).toMatchObject({
      model: "deepseek/deepseek-v4-flash",
      max_tokens: 1,
    });
    expect(result.status).toBe(error ? "error" : "ok");
    if (error) expect(result.error).toContain(error);
    expect(result.errorKind).toBe(kind);
  });
});

describe("Qoder connection", () => {
  const stubQoder = (exchangeStatus: number, listStatus: number) =>
    stubFetch((url) => {
      if (url.includes("/jobToken/exchange")) {
        return json({ token: "jt-x", expires_in: 3600 }, exchangeStatus);
      }
      if (url.includes("/userinfo")) return json({ id: "user-tc" });
      if (url.includes("/model/list")) {
        return json({ chat: [{ key: "ultimate" }] }, listStatus);
      }
      throw new Error(`unexpected request: ${url}`);
    });

  test("proves the PAT without a completion, ignoring a cached token", async () => {
    const { accountId } = setup("qoder", "https://api3.qoder.sh", "pt-tc");
    stubQoder(200, 200);
    expect(await testConnection(accountId)).toMatchObject({ status: "ok" });
    expect(calls).toHaveLength(3);

    stubQoder(200, 403);
    expect((await testConnection(accountId)).error).toContain(
      "model list was refused",
    );

    // The PAT was revoked while its job token is still cached.
    stubQoder(401, 200);
    const revoked = await testConnection(accountId);
    expect(revoked.error).toContain("PAT exchange failed");
    expect(revoked.errorKind).toBe("auth");
  });
});

describe("Antigravity", () => {
  const BASE = "https://daily-cloudcode-pa.googleapis.com";

  function setupOAuth(): string {
    const { providerId } = setup("antigravity", BASE);
    const { id } = addAccount(providerId, {
      label: "oauth",
      apiKey: "stale",
      oauth: { refreshToken: "rt", projectId: "proj", expiresIn: 3600 },
    });
    run(
      "UPDATE provider_accounts SET oauth_expires_at = '2020-01-01T00:00:00Z' WHERE id = ?",
      id,
    );
    return id;
  }

  test("the connection probe uses the client identity from config", async () => {
    const id = setupOAuth();
    stubFetch((url) =>
      url.includes("oauth2")
        ? json({ access_token: "fresh", expires_in: 3600 })
        : json({}, 429),
    );
    const result = await testConnection(id);
    const probe = calls.at(-1);
    expect(probe?.headers.get("user-agent")).toBe(ANTIGRAVITY_USER_AGENT);
    expect(probe?.headers.get("authorization")).toBe("Bearer fresh");
    expect(probe?.body).toEqual({ project: "proj" });
    expect(result.errorKind).toBe("rate_limit");
  });

  test("testModel refreshes an expired access token first", async () => {
    const id = setupOAuth();
    stubFetch((url) =>
      url.includes("oauth2")
        ? json({ access_token: "fresh", expires_in: 3600 })
        : json({
            response: {
              candidates: [
                { content: { parts: [{ text: "OK" }] }, finishReason: "STOP" },
              ],
            },
          }),
    );
    const result = await testModel(id, "gemini-4-hydrogen-low");
    expect(result).toMatchObject({ status: "ok" });
    const chat = calls.at(-1);
    expect(chat?.url).toContain(BASE);
    expect(chat?.headers.get("authorization")).toBe("Bearer fresh");
    expect(chat?.body.project).toBe("proj");
  });
});

describe("test routes and account health", () => {
  async function testModelRoute(accountId: string): Promise<Response> {
    const route = providersRoutes["POST /api/providers/models/:modelId/test"];
    if (!route) throw new Error("route is not registered");
    return route(
      new Request("http://localhost/", {
        method: "POST",
        body: JSON.stringify({ accountId }),
      }),
      { modelId: "some-model" },
    );
  }

  test("a model the upstream does not know leaves the account alone", async () => {
    const { accountId } = setup("openai", "https://host.test/v1");
    stubFetch(() => json({ error: { message: "no such model" } }, 404));
    expect((await testModelRoute(accountId)).status).toBe(400);
    expect(getAccount(accountId)).toMatchObject({
      status: "active",
      cooldownUntil: null,
    });
  });

  test("an empty answer leaves the account alone", async () => {
    const { accountId } = setup("openai", "https://host.test/v1");
    stubFetch(() => json({ choices: [{ message: {} }] }));
    expect((await testModelRoute(accountId)).status).toBe(400);
    expect(getAccount(accountId)?.cooldownUntil).toBeNull();
  });

  test("a rejected key gets the long auth cooldown", async () => {
    const { accountId } = setup("openai", "https://host.test/v1");
    stubFetch(() => json({}, 401));
    const route = providersRoutes["POST /api/providers/accounts/:id/test"];
    const response = await route?.(new Request("http://localhost/"), {
      id: accountId,
    });
    expect(response?.status).toBe(400);
    const row = get<{ cooldown_until: string }>(
      "SELECT cooldown_until FROM provider_accounts WHERE id = ?",
      accountId,
    );
    const cooldownMs = Date.parse(row?.cooldown_until ?? "") - Date.now();
    expect(cooldownMs).toBeGreaterThan(60_000);
  });
});

test("the Command Code catalog can be fetched without a connection", async () => {
  const { id } = createProvider({
    name: "CC without accounts",
    transport: "command-code",
    baseUrl: "https://cc.test",
    prefix: "cc-none",
  });
  stubFetch(() =>
    json({
      data: [{ id: "a/b", supported_endpoints: ["/chat/completions"] }],
    }),
  );
  const route = providersRoutes["POST /api/providers/:id/models/fetch"];
  const response = await route?.(new Request("http://localhost/"), { id });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({
    models: [{ modelId: "a/b" }],
  });
});
