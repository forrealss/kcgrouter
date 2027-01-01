import { beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { ProviderError } from "../../providers/retry";
import type {
  CanonicalResponse,
  CanonicalStreamChunk,
  ProviderAdapter,
} from "../../providers/types";

type Script = {
  send?: () => CanonicalResponse;
  stream?: () => ReadableStream<CanonicalStreamChunk>;
};

/** What each credential does, and which credentials were tried. */
let scripts: Record<string, Script> = {};
let tried: string[] = [];

function scriptFor(apiKey: string): Script {
  tried.push(apiKey);
  const script = scripts[apiKey];
  if (!script) throw new Error(`no script for ${apiKey}`);
  return script;
}

const fakeAdapter: ProviderAdapter = {
  transport: "command-code",
  async send(_req, credential) {
    return scriptFor(credential.apiKey).send?.() as CanonicalResponse;
  },
  async sendStream(_req, credential) {
    return scriptFor(
      credential.apiKey,
    ).stream?.() as ReadableStream<CanonicalStreamChunk>;
  },
};
mock.module("../../providers/registry", () => ({
  getAdapter: () => fakeAdapter,
  adapterRegistry: { "command-code": fakeAdapter },
}));

const { runMigrations } = await import("../../../db/migrations");
const { get, query, run } = await import("../../../db/client");
const Registry = await import("../provider-registry.service");
const ComboEngine = await import("../combo-engine.service");
const QuotaTracker = await import("../quota-tracker.service");
const { handleChatRequest } = await import("../router.service");

const ok: CanonicalResponse = {
  message: { role: "assistant", content: [{ type: "text", text: "ok" }] },
  usage: { inputTokens: 1, outputTokens: 1 },
  finishReason: "stop",
};

const fail = (status: number, text: string, kind?: "request") => () => {
  throw new ProviderError("Test", status, text, null, 0, kind);
};

/** Yields the chunks one by one, then fails or closes. */
function streamOf(
  chunks: CanonicalStreamChunk[],
  error?: Error,
): ReadableStream<CanonicalStreamChunk> {
  let i = 0;
  return new ReadableStream({
    pull(controller) {
      const chunk = chunks[i++];
      if (chunk) controller.enqueue(chunk);
      else if (error) throw error;
      else controller.close();
    },
  });
}

let provider: ReturnType<typeof Registry.createProvider>;
let ids: string[] = [];

beforeAll(() => {
  runMigrations();
  if (!get("SELECT * FROM app_settings WHERE id = 1")) {
    run(
      "INSERT INTO app_settings (id, password_hash, theme, token_saver_default_enabled, caveman_enabled, caveman_level, ponytail_enabled, ponytail_level, created_at, updated_at) VALUES (1, '', 'light', 0, 0, 'full', 0, 'full', '', '')",
    );
  }
});

beforeEach(() => {
  const suffix = Math.random().toString(36).slice(2, 8);
  provider = Registry.createProvider({
    name: `Errors-${suffix}`,
    transport: "command-code",
    baseUrl: "https://x.invalid",
    prefix: `err${suffix}`,
  });
  ids = ["one", "two"].map(
    (label) =>
      Registry.addAccount(provider.id, { label, apiKey: `sk_${label}` }).id,
  );
  scripts = {};
  tried = [];
});

function call(
  opts: {
    stream?: boolean;
    sourceFormat?: "openai" | "anthropic";
    target?: string;
    signal?: AbortSignal;
  } = {},
) {
  const target = opts.target ?? `${provider.prefix}/m`;
  return handleChatRequest({
    rawBody: { model: target, messages: [{ role: "user", content: "hi" }] },
    sourceFormat: opts.sourceFormat ?? "openai",
    targetSelector: target,
    stream: opts.stream ?? false,
    signal: opts.signal,
  });
}

const account = (index: number) => Registry.getAccount(ids[index] ?? "");
const usageRows = () =>
  query<{ status: string; output_tokens: number }>(
    "SELECT status, output_tokens FROM usage_records WHERE provider_account_id IN (?, ?) ORDER BY rowid",
    ids[0] ?? "",
    ids[1] ?? "",
  );

function createFallbackCombo() {
  const combo = ComboEngine.createCombo(`combo-${provider.prefix}`, "fallback");
  ids.forEach((providerAccountId, priority) => {
    ComboEngine.addMember(combo.id, {
      providerAccountId,
      modelName: "m",
      priority,
    });
  });
  return combo;
}

describe("request-level failures", () => {
  test("an invalid request returns its status without cooling or failing over", async () => {
    scripts.sk_one = { send: fail(400, "prompt is too long") };
    const res = await call();
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      error: { type: "invalid_request_error" },
    });
    expect(tried).toEqual(["sk_one"]);
    expect(account(0)?.cooldownUntil).toBeNull();
    expect(usageRows().map((r) => r.status)).toEqual(["error"]);
  });

  test("Anthropic clients get the matching error type", async () => {
    scripts.sk_one = { send: fail(413, "too large") };
    const res = await call({ sourceFormat: "anthropic" });
    expect(res.status).toBe(413);
    expect(res.body).toMatchObject({
      type: "error",
      error: { type: "invalid_request_error" },
    });
  });

  test.each([
    [404, "no such model"],
    [400, "INVALID_MODEL_ID"],
  ])(
    "an unknown model (%i %s) tries the next account, uncooled",
    async (status, text) => {
      scripts.sk_one = { send: fail(status, text) };
      scripts.sk_two = { send: () => ok };
      const res = await call();
      expect(res.status).toBe(200);
      expect(tried).toEqual(["sk_one", "sk_two"]);
      expect(account(0)?.cooldownUntil).toBeNull();
    },
  );

  test("a 403 the adapter marks as request does not disable the account", async () => {
    scripts.sk_one = { send: fail(403, "content_policy_refused", "request") };
    scripts.sk_two = { send: fail(403, "content_policy_refused", "request") };
    const res = await call();
    expect(res.status).toBe(403);
    expect(account(0)?.cooldownUntil).toBeNull();
  });

  test("a combo passes the upstream status on when every member rejects", async () => {
    scripts.sk_one = { send: fail(400, "bad parameter") };
    scripts.sk_two = { send: fail(404, "no such model") };
    const combo = createFallbackCombo();

    const rejected = await call({ target: combo.name });
    expect(tried).toEqual(["sk_one", "sk_two"]);
    expect(rejected.status).toBe(404);

    scripts.sk_two = { send: fail(502, "down") };
    expect((await call({ target: combo.name })).status).toBe(503);
  });
});

describe("cooldown response", () => {
  test("sends Retry-After for the earliest enabled account", async () => {
    Registry.recordAccountError(ids[0] ?? "", "x", "rate_limit", 90_000);
    Registry.recordAccountError(ids[1] ?? "", "x", "rate_limit", 30_000);
    const res = await call();
    expect(res.status).toBe(503);
    expect(Number(res.headers["Retry-After"])).toBeGreaterThanOrEqual(29);
    expect(Number(res.headers["Retry-After"])).toBeLessThanOrEqual(30);
  });

  test("sends none when every account is disabled", async () => {
    for (const id of ids) Registry.updateAccount(id, { enabled: false });
    const res = await call();
    expect(res.status).toBe(503);
    expect(res.headers["Retry-After"]).toBeUndefined();
  });
});

describe("streaming failures", () => {
  const read = (body: unknown) =>
    new Response(body as ReadableStream<Uint8Array>).text();

  test("an error before any output fails over with its real status", async () => {
    scripts.sk_one = {
      stream: () =>
        streamOf(
          [{ reasoning: "" }, { usage: { inputTokens: 3, outputTokens: 0 } }],
          new ProviderError("Test", 429, "throttled", null, 0),
        ),
    };
    scripts.sk_two = {
      stream: () =>
        streamOf([{ delta: "he" }, { delta: "llo" }, { finishReason: "stop" }]),
    };
    const res = await call({ stream: true });
    expect(res.status).toBe(200);
    const raw = await read(res.body);
    expect(raw).toContain('"content":"he"');
    expect(raw).toContain('"content":"llo"');
    expect(tried).toEqual(["sk_one", "sk_two"]);
    expect(account(0)?.status).toBe("error");
    // rate_limit raises the backoff level, server_error resets it.
    expect(account(0)?.backoffLevel).toBe(1);
  });

  test.each(["openai", "anthropic"] as const)(
    "a failure midway is recorded as an error (%s)",
    async (sourceFormat) => {
      scripts.sk_one = {
        stream: () =>
          streamOf(
            [
              { delta: "partial" },
              { usage: { inputTokens: 7, outputTokens: 2 } },
            ],
            new ProviderError("Test", 502, "died", null, 0),
          ),
      };
      const res = await call({ stream: true, sourceFormat });
      const raw = await read(res.body);
      expect(raw).toContain("partial");
      expect(raw).toContain("died");
      expect(usageRows()).toEqual([{ status: "error", output_tokens: 2 }]);
      expect(account(0)?.status).toBe("error");
      expect(QuotaTracker.getState(ids[0] ?? "").tokensUsed).toBe(9);
    },
  );

  test("a client disconnect is not an account failure", async () => {
    let cancelled = false;
    scripts.sk_one = {
      stream: () =>
        new ReadableStream<CanonicalStreamChunk>({
          start(controller) {
            controller.enqueue({ delta: "a" });
          },
          cancel() {
            cancelled = true;
          },
        }),
    };
    const res = await call({ stream: true });
    const reader = (res.body as ReadableStream<Uint8Array>).getReader();
    await reader.read();
    await reader.cancel("client gone");
    await Bun.sleep(5);
    expect(cancelled).toBe(true);
    expect(account(0)?.status).toBe("active");
    expect(account(0)?.cooldownUntil).toBeNull();
    expect(usageRows().map((r) => r.status)).toEqual(["success"]);
  });

  test("a disconnect before any output cancels the upstream", async () => {
    let cancelled = false;
    scripts.sk_one = {
      stream: () =>
        new ReadableStream<CanonicalStreamChunk>({
          start(controller) {
            controller.enqueue({ usage: { inputTokens: 3, outputTokens: 0 } });
          },
          cancel() {
            cancelled = true;
          },
        }),
    };
    const client = new AbortController();
    const pending = call({ stream: true, signal: client.signal });
    await Bun.sleep(5);
    client.abort();
    await pending;
    expect(cancelled).toBe(true);
    expect(tried).toEqual(["sk_one"]);
    expect(account(0)?.cooldownUntil).toBeNull();
    expect(usageRows().map((r) => r.status)).toEqual(["success"]);
    expect(QuotaTracker.getState(ids[0] ?? "").tokensUsed).toBe(3);
  });

  test("nothing fails over once the client is gone", async () => {
    const client = new AbortController();
    scripts.sk_one = {
      send: () => {
        client.abort();
        return fail(502, "down")();
      },
    };
    const { signal } = client;
    expect((await call({ signal })).status).toBe(502);
    expect(tried).toEqual(["sk_one"]);

    Registry.recordAccountSuccess(ids[0] ?? "");
    const { name } = createFallbackCombo();
    expect((await call({ target: name, signal })).status).toBe(503);
    expect(tried).toEqual(["sk_one", "sk_one"]);
  });
});
