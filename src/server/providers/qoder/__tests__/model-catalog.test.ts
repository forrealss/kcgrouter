import { afterEach, describe, expect, test } from "bun:test";

import { ProviderError } from "../../retry";
import {
  getQoderModelConfig,
  invalidateQoderJobToken,
  resolveQoderCredentials,
  resolveQoderModels,
} from "../model-catalog";

type FetchHandler = (url: string, init: RequestInit) => Promise<Response>;

let restoreFetch: (() => void) | null = null;

function stubFetch(handler: FetchHandler): void {
  const original = globalThis.fetch;
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    handler(String(input), init ?? {})) as typeof fetch;
  restoreFetch = () => {
    globalThis.fetch = original;
  };
}

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const realNow = Date.now;

afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
  Date.now = realNow;
});

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/** Move the clock; both caches read Date.now. */
function advance(ms: number): void {
  const now = Date.now();
  Date.now = () => now + ms;
}

/**
 * Stub the endpoints of one account. `modelList` answers /model/list and
 * `exchange` is the PAT exchange payload.
 */
function stubAccount(options: {
  userId: string;
  exchange?: Record<string, unknown>;
  modelList?: () => Response;
}) {
  const counts = { exchange: 0, modelList: 0 };
  stubFetch(async (url) => {
    if (url.includes("/jobToken/exchange")) {
      counts.exchange++;
      return jsonResponse({
        token: `jt-${options.userId}-${counts.exchange}`,
        expires_in: 86_400,
        ...options.exchange,
      });
    }
    if (url.includes("/userinfo")) return jsonResponse({ id: options.userId });
    if (url.includes("/model/list") && options.modelList) {
      counts.modelList++;
      return options.modelList();
    }
    return jsonResponse({}, 404);
  });
  return counts;
}

async function rejection(promise: Promise<unknown>): Promise<ProviderError> {
  const err = await promise.then(
    () => null,
    (e) => e,
  );
  expect(err).toBeInstanceOf(ProviderError);
  return err;
}

describe("resolveQoderCredentials", () => {
  test("exchanges a PAT for a job token and resolves the userId", async () => {
    const calls: string[] = [];
    stubFetch(async (url, init) => {
      calls.push(url);
      if (url.includes("/jobToken/exchange")) {
        expect(init.method).toBe("POST");
        const body = JSON.parse(String(init.body));
        expect(body.personal_token).toBe("pt-abc123");
        return jsonResponse({ token: "jt-exchanged", expires_in: 3600 });
      }
      if (url.includes("/userinfo")) {
        expect(init.headers).toMatchObject({
          Authorization: "Bearer jt-exchanged",
        });
        return jsonResponse({ id: "user-42" });
      }
      return jsonResponse({}, 404);
    });

    const resolved = await resolveQoderCredentials("pt-abc123");
    expect(resolved.accessToken).toBe("jt-exchanged");
    expect(resolved.userId).toBe("user-42");
    expect(resolved.machineId).toMatch(/^[0-9a-f-]{36}$/);
    expect(calls.length).toBe(2);
  });

  test("reuses the cached job token without re-exchanging", async () => {
    let exchangeCount = 0;
    stubFetch(async (url, _init) => {
      if (url.includes("/jobToken/exchange")) {
        exchangeCount += 1;
        return jsonResponse({ token: "jt-cached", expires_in: 86400 });
      }
      if (url.includes("/userinfo")) {
        return jsonResponse({ id: "user-7" });
      }
      return jsonResponse({}, 404);
    });

    await resolveQoderCredentials("pt-cacheme");
    const second = await resolveQoderCredentials("pt-cacheme");
    expect(second.accessToken).toBe("jt-cached");
    expect(exchangeCount).toBe(1);
  });

  test("uses a job token directly and resolves the userId via userinfo", async () => {
    stubFetch(async (url) => {
      if (url.includes("/userinfo")) {
        return jsonResponse({ userId: "user-jt" });
      }
      return jsonResponse({}, 404);
    });

    const resolved = await resolveQoderCredentials("jt-direct-token");
    expect(resolved.accessToken).toBe("jt-direct-token");
    expect(resolved.userId).toBe("user-jt");
  });

  test("throws a clear error when the PAT exchange fails", async () => {
    stubFetch(async () => jsonResponse({ error: "bad token" }, 401));

    await expect(resolveQoderCredentials("pt-badtoken")).rejects.toThrow(
      /PAT exchange failed/,
    );
  });

  test.each([
    [401, 401, "auth"],
    // A 400 is about the PAT too: it must not stop failover.
    [400, 400, "auth"],
    [503, 503, undefined],
  ])("reports a %i from the PAT exchange", async (upstream, status, kind) => {
    stubFetch(async () => jsonResponse({ error: "no" }, upstream));
    const err = await rejection(resolveQoderCredentials("pt-rejected"));
    expect(err.status).toBe(status);
    expect(err.kind).toBe(kind as ProviderError["kind"]);
  });

  test.each([
    ["seconds", { expires_in: 86_400 }],
    ["milliseconds", { expires_in: 86_400_000 }],
    ["a far date", { expires_at: "2999-01-01T00:00:00Z" }],
    ["an unreadable date", { expires_at: "soon", expires_in: 86_400 }],
  ])("a job token expiring in %s lives a day", async (name, exchange) => {
    const pat = `pt-ttl-${name}`;
    const counts = stubAccount({ userId: "user-ttl", exchange });
    await resolveQoderCredentials(pat);
    advance(23 * HOUR);
    await resolveQoderCredentials(pat);
    expect(counts.exchange).toBe(1);
    advance(1 * HOUR);
    await resolveQoderCredentials(pat);
    expect(counts.exchange).toBe(2);
  });

  test("a failed userinfo is asked again without a new exchange", async () => {
    let exchanges = 0;
    let userinfo = 0;
    stubFetch(async (url) => {
      if (url.includes("/jobToken/exchange")) {
        exchanges++;
        return jsonResponse({ token: "jt-userinfo", expires_in: 86_400 });
      }
      return ++userinfo === 1
        ? jsonResponse({}, 500)
        : jsonResponse({ id: "user-late" });
    });
    const err = await rejection(resolveQoderCredentials("pt-userinfo"));
    expect(err.status).toBe(502);
    const resolved = await resolveQoderCredentials("pt-userinfo");
    expect(resolved.userId).toBe("user-late");
    expect(exchanges).toBe(1);
  });

  test("parallel requests share one exchange", async () => {
    const counts = stubAccount({ userId: "user-parallel" });
    await Promise.all([
      resolveQoderCredentials("pt-parallel"),
      resolveQoderCredentials("pt-parallel"),
    ]);
    expect(counts.exchange).toBe(1);
  });

  test("invalidation forces an exchange; the machine id follows the user", async () => {
    const counts = stubAccount({ userId: "user-machine" });
    const first = await resolveQoderCredentials("pt-machine");
    invalidateQoderJobToken("pt-machine");
    const second = await resolveQoderCredentials("pt-machine");
    expect(counts.exchange).toBe(2);
    expect(second.accessToken).not.toBe(first.accessToken);
    expect(second.machineId).toBe(first.machineId);

    const otherPat = await resolveQoderCredentials("pt-machine-2");
    expect(otherPat.machineId).toBe(first.machineId);
  });

  test("rejects tokens that are neither PAT nor job token", async () => {
    stubFetch(async () => jsonResponse({}, 404));

    await expect(
      resolveQoderCredentials("dt-some-device-token"),
    ).rejects.toThrow(/Personal Access Token/);
    await expect(resolveQoderCredentials("random-string")).rejects.toThrow(
      /Personal Access Token/,
    );
  });
});

describe("model catalog", () => {
  const list = (chat: unknown, extra = {}) => jsonResponse({ chat, ...extra });

  test("lists models the IDE hides and the ones the catalog omits", async () => {
    stubAccount({
      userId: "user-list",
      modelList: () =>
        list([
          { key: "auto", display_name: "Auto" },
          { key: "hidden", display_name: "Hidden", enable: false },
          { key: "smodel", display_name: "Sonus 2" },
        ]),
    });
    const catalog = await resolveQoderModels("pt-list");
    expect(catalog?.models.map((m) => [m.id, m.name])).toEqual([
      ["auto", "Auto"],
      ["hidden", "Hidden"],
      ["smodel", "Sonus 2"],
      ["cmodel", "Cantus"],
    ]);
  });

  test("uses the assistant list only when there is no chat list", async () => {
    const assistant = [{ key: "auto", source: "assistant" }];
    stubAccount({
      userId: "user-scene-a",
      modelList: () => list(undefined, { assistant }),
    });
    expect((await getQoderModelConfig("pt-scene-a", "auto")).source).toBe(
      "assistant",
    );
    stubAccount({
      userId: "user-scene-b",
      modelList: () => list([{ key: "lite" }], { assistant }),
    });
    // Not in this account's list, but another account may have it.
    const err = await rejection(getQoderModelConfig("pt-scene-b", "auto"));
    expect(err.status).toBe(404);
  });

  test("falls back to the static block when the list is unreachable", async () => {
    const modelList = () => {
      throw new Error("ENOTFOUND");
    };
    stubAccount({ userId: "user-down", modelList });
    expect(await getQoderModelConfig("pt-down", "ultimate")).toMatchObject({
      key: "ultimate",
      display_name: "Ultimate",
      format: "openai",
      source: "system",
      max_input_tokens: 200_000,
    });
    expect(
      (await rejection(getQoderModelConfig("pt-down", "brand-new"))).status,
    ).toBe(502);
  });

  test("keeps using an expired list when the refresh fails", async () => {
    let up = true;
    const counts = stubAccount({
      userId: "user-stale",
      modelList: () => {
        if (up) return list([{ key: "auto", marker: "live" }]);
        throw new Error("timeout");
      },
    });
    await getQoderModelConfig("pt-stale", "auto");
    up = false;
    advance(2 * HOUR);
    expect((await getQoderModelConfig("pt-stale", "auto")).marker).toBe("live");
    // The next request does not wait for another failing fetch.
    await getQoderModelConfig("pt-stale", "auto");
    expect(counts.modelList).toBe(2);
    // The import dialog asked for a live list and must see the failure.
    expect(
      await resolveQoderModels("pt-stale", { forceRefresh: true }),
    ).toBeNull();
  });

  test("an unlisted model uses the static block, a listed one the live block", async () => {
    const counts = stubAccount({
      userId: "user-unlisted",
      modelList: () => list([{ key: "smodel", marker: "live" }]),
    });
    expect((await getQoderModelConfig("pt-unlisted", "smodel")).marker).toBe(
      "live",
    );
    advance(30 * MINUTE);
    expect(await getQoderModelConfig("pt-unlisted", "cmodel")).toEqual({
      key: "cmodel",
      display_name: "Cantus",
      model: "",
      format: "openai",
      source: "system",
      url: "",
      is_vl: true,
      is_reasoning: true,
      max_input_tokens: 180_000,
    });
    expect(counts.modelList).toBe(1);
  });

  test("an unknown model refreshes an older list once, never a guess", async () => {
    const chat = [{ key: "auto" }];
    const counts = stubAccount({
      userId: "user-unknown",
      modelList: () => list(chat),
    });
    await getQoderModelConfig("pt-unknown", "auto");
    advance(30 * MINUTE);
    // "ultimate" has a static entry, but the live list says it is not there.
    for (let i = 0; i < 2; i++) {
      const err = await rejection(
        getQoderModelConfig("pt-unknown", "ultimate"),
      );
      expect(err.status).toBe(404);
    }
    expect(counts.modelList).toBe(2);

    chat.push({ key: "ultimate" });
    advance(30 * MINUTE);
    expect((await getQoderModelConfig("pt-unknown", "ultimate")).key).toBe(
      "ultimate",
    );
  });
});
