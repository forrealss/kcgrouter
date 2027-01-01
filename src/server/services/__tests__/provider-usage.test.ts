import { afterEach, describe, expect, test } from "bun:test";
import { runMigrations } from "../../../db/migrations";
import { addAccount, createProvider } from "../provider-registry.service";
import {
  fetchCommandCodeUsage,
  fetchKiroUsage,
  fetchQoderUsage,
  getAllProviderUsage,
  getProviderUsage,
  parseQoderPlan,
  parseQoderUsageResponse,
} from "../provider-usage.service";

let restoreFetch: (() => void) | null = null;

function stubFetch(
  handler: (url: string, init: RequestInit) => Promise<Response>,
): void {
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

afterEach(() => {
  restoreFetch?.();
  restoreFetch = null;
});

describe("parseQoderUsageResponse", () => {
  test("maps userQuota into a credit row with used/total", () => {
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 120, total: 500, remaining: 380, unit: "credits" },
      totalUsagePercentage: 24,
      isQuotaExceeded: false,
    });

    expect(quotas).toHaveLength(1);
    expect(quotas[0]).toMatchObject({
      name: "credit",
      used: 120,
      total: 500,
      resetAt: null,
    });
  });

  test("surfaces the expiresAt reset timestamp as ISO on every row", () => {
    const expiresAtMs = 1_800_000_000_000;
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 10, total: 100 },
      orgResourcePackage: { used: 5, total: 50 },
      expiresAt: expiresAtMs,
    });

    expect(quotas).toHaveLength(2);
    for (const q of quotas) {
      expect(q.resetAt).toBe(new Date(expiresAtMs).toISOString());
    }
  });

  test("only adds the organization row when the payload carries org quota", () => {
    const withOrg = parseQoderUsageResponse({
      userQuota: { used: 1, total: 10 },
      orgResourcePackage: { used: 2, total: 20 },
    });
    expect(withOrg.map((q) => q.name)).toEqual(["credit", "Organization"]);

    const emptyOrg = parseQoderUsageResponse({
      userQuota: { used: 1, total: 10 },
      orgResourcePackage: {},
    });
    expect(emptyOrg).toHaveLength(1);
  });

  test("add-on credits get their own row, which never resets", () => {
    const addOnQuota = { used: 200, total: 2200, remaining: 2000 };
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 1, total: 10 },
      addOnQuota,
      expiresAt: 1_800_000_000_000,
    });
    expect(quotas.map((q) => q.name)).toEqual(["credit", "Add-on"]);
    expect(quotas[1]).toEqual({
      name: "Add-on",
      used: 200,
      total: 2200,
      resetAt: null,
      kind: "window",
    });
    // An account can hold nothing but add-on credits.
    expect(parseQoderUsageResponse({ addOnQuota })).toHaveLength(1);
  });

  test("the never-expires sentinel is no reset date", () => {
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 1, total: 10 },
      orgResourcePackage: { used: 1, total: 10 },
      expiresAt: 253_402_214_400_000,
    });
    expect(quotas.map((q) => q.resetAt)).toEqual([null, null]);
  });

  test("reads the organization block from sharedQuota and its cap", () => {
    expect(
      parseQoderUsageResponse({ sharedQuota: { used: 5, cap: 50 } }),
    ).toMatchObject([{ name: "Organization", used: 5, total: 50 }]);
  });

  test("tolerates missing, malformed or data-empty payloads", () => {
    expect(parseQoderUsageResponse(null)).toEqual([]);
    expect(parseQoderUsageResponse("nope")).toEqual([]);
    // A structurally valid but data-empty payload must not produce a
    // misleading zeroed "habis" credit row.
    expect(parseQoderUsageResponse({})).toEqual([]);
    expect(
      parseQoderUsageResponse({ userQuota: { used: 0, total: 0 } }),
    ).toEqual([]);
  });

  test("coerces string numbers and ignores invalid values", () => {
    const quotas = parseQoderUsageResponse({
      userQuota: { used: "42", total: "100" },
      expiresAt: "not-a-number",
    });
    expect(quotas[0]).toMatchObject({ used: 42, total: 100, resetAt: null });
  });

  test("clamps used to total so the card cannot render negative percentages", () => {
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 150, total: 100 },
      orgResourcePackage: { used: 999, total: 50 },
    });
    expect(quotas[0]).toMatchObject({ name: "credit", used: 100, total: 100 });
    expect(quotas[1]).toMatchObject({
      name: "Organization",
      used: 50,
      total: 50,
    });
  });
});

describe("parseQoderPlan", () => {
  test("prefers the userTag when present", () => {
    expect(
      parseQoderPlan({ plan: "PLAN_TIER_PRO", userTag: "Qoder Pro" }),
    ).toBe("Qoder Pro");
  });

  test("strips the PLAN_TIER_ prefix and title-cases the plan id", () => {
    expect(parseQoderPlan({ plan: "PLAN_TIER_PRO" })).toBe("Pro");
    expect(parseQoderPlan({ plan: "PLAN_TIER_FREE_TRIAL" })).toBe("Free Trial");
  });

  test("passes through a plan id without the prefix verbatim", () => {
    expect(parseQoderPlan({ plan: "enterprise" })).toBe("Enterprise");
  });

  test("returns undefined when no plan info exists", () => {
    expect(parseQoderPlan({})).toBeUndefined();
    expect(parseQoderPlan(null)).toBeUndefined();
    expect(parseQoderPlan("nope")).toBeUndefined();
    expect(parseQoderPlan({ plan: "PLAN_TIER_" })).toBeUndefined();
  });
});

describe("fetchQoderUsage", () => {
  function usageStub(overrides?: {
    quotaStatus?: number;
    statusStatus?: number;
    plan?: unknown;
  }) {
    const {
      quotaStatus = 200,
      statusStatus = 200,
      plan = "Qoder Pro",
    } = overrides ?? {};
    return async (url: string): Promise<Response> => {
      if (url.includes("/jobToken/exchange")) {
        return jsonResponse({ token: "jt-test", expires_in: 3600 });
      }
      if (url.includes("/userinfo")) {
        return jsonResponse({ id: "user-1" });
      }
      if (url.includes("/api/v2/quota/usage")) {
        return jsonResponse(
          { userQuota: { used: 10, total: 100 } },
          quotaStatus,
        );
      }
      if (url.includes("/api/v3/user/status")) {
        return jsonResponse(
          { plan: "PLAN_TIER_PRO", userTag: plan },
          statusStatus,
        );
      }
      return jsonResponse({}, 404);
    };
  }

  test("returns quotas and the plan when both fetches succeed", async () => {
    stubFetch(usageStub());
    const result = await fetchQoderUsage("pt-plan-test");
    expect(result).not.toBeNull();
    expect(result?.plan).toBe("Qoder Pro");
    expect(result?.quotas[0]).toMatchObject({
      name: "credit",
      used: 10,
      total: 100,
    });
  });

  test("a failed status fetch still returns the quotas without a plan", async () => {
    stubFetch(usageStub({ statusStatus: 500 }));
    const result = await fetchQoderUsage("pt-statusfail");
    expect(result).not.toBeNull();
    expect(result?.plan).toBeUndefined();
    expect(result?.quotas[0]).toMatchObject({ used: 10, total: 100 });
  });

  test("a refused quota fetch explains itself instead of showing nothing", async () => {
    stubFetch(usageStub({ quotaStatus: 401 }));
    const result = await fetchQoderUsage("pt-quotafail");
    expect(result?.quotas).toEqual([]);
    expect(result?.message).toContain("HTTP 401");
  });

  test("a revoked job token is exchanged again once", async () => {
    let exchanges = 0;
    const stub = usageStub();
    stubFetch(async (url, init) => {
      if (url.includes("/jobToken/exchange")) {
        return jsonResponse({ token: `jt-${++exchanges}`, expires_in: 3600 });
      }
      const auth = new Headers(init.headers).get("authorization");
      if (url.includes("/quota/usage") && auth === "Bearer jt-1") {
        return jsonResponse({}, 403);
      }
      return stub(url);
    });
    const result = await fetchQoderUsage("pt-revoked-job-token");
    expect(exchanges).toBe(2);
    expect(result?.quotas).toHaveLength(1);
  });

  test("a refused PAT is reported", async () => {
    stubFetch(async () => jsonResponse({ message: "bad token" }, 401));
    const result = await fetchQoderUsage("pt-refused");
    expect(result?.quotas).toEqual([]);
    expect(result?.message).toContain("PAT exchange failed");
  });
});

describe("fetchKiroUsage", () => {
  const RESET = 1_893_456_000; // 2030-01-01, in seconds
  const isoOf = (seconds: number) => new Date(seconds * 1000).toISOString();

  function breakdown(extra: Record<string, unknown> = {}) {
    return {
      resourceType: "CREDIT",
      currentUsageWithPrecision: 12.5,
      usageLimitWithPrecision: 50,
      ...extra,
    };
  }

  test("reads epoch seconds and ISO dates", async () => {
    stubFetch(async () =>
      jsonResponse({
        subscriptionInfo: { subscriptionTitle: "KIRO PRO" },
        nextDateReset: RESET,
        usageBreakdownList: [
          breakdown({ freeTrialInfo: { freeTrialExpiry: RESET + 60 } }),
        ],
      }),
    );
    const result = await fetchKiroUsage("key");
    expect(result.plan).toBe("KIRO PRO");
    expect(result.quotas.map((q) => [q.name, q.resetAt])).toEqual([
      ["credit", isoOf(RESET)],
      ["credit (free trial)", isoOf(RESET + 60)],
    ]);

    restoreFetch?.();
    stubFetch(async () =>
      jsonResponse({
        nextDateReset: isoOf(RESET),
        usageBreakdownList: [breakdown()],
      }),
    );
    expect((await fetchKiroUsage("key")).quotas[0]?.resetAt).toBe(isoOf(RESET));
  });

  test("sums active bonuses and resets at the earliest expiry", async () => {
    const bonus = { status: "ACTIVE", usageLimit: 500, currentUsage: 100 };
    stubFetch(async () =>
      jsonResponse({
        usageBreakdownList: [
          breakdown({
            bonuses: [
              { ...bonus, expiresAt: RESET },
              { ...bonus, usageLimit: 200, expiresAt: RESET - 60 },
              { ...bonus, usageLimit: 50, currentUsage: 1 },
              { ...bonus, expiresAt: 1_600_000_000 },
              { ...bonus, status: "EXHAUSTED", expiresAt: RESET },
            ],
          }),
          breakdown({ resourceType: "VIBE", bonuses: [] }),
        ],
      }),
    );
    const { quotas } = await fetchKiroUsage("key");
    expect(quotas.map((q) => q.name)).toEqual([
      "credit",
      "credit (bonus)",
      "vibe",
    ]);
    expect(quotas[1]).toMatchObject({
      used: 201,
      total: 750,
      resetAt: isoOf(RESET - 60),
    });
  });

  test("identifies as the current client and only falls back in us-east-1", async () => {
    const calls: { host: string; headers: Headers }[] = [];
    stubFetch(async (url, init) => {
      calls.push({
        host: new URL(url).host,
        headers: new Headers(init.headers),
      });
      return jsonResponse({}, calls.length === 1 ? 403 : 400);
    });

    const result = await fetchKiroUsage("key");
    expect(calls.map((c) => c.host)).toEqual([
      "q.us-east-1.amazonaws.com",
      "codewhisperer.us-east-1.amazonaws.com",
    ]);
    expect(calls[0]?.headers.get("user-agent")).toMatch(/KiroIDE-\d/);
    expect(calls[0]?.headers.get("tokentype")).toBe("API_KEY");
    expect(result.quotas).toEqual([]);
    expect(result.message).toContain("HTTP 403");

    calls.length = 0;
    await fetchKiroUsage("key", "https://q.eu-central-1.amazonaws.com/");
    expect(calls.map((c) => c.host)).toEqual(["q.eu-central-1.amazonaws.com"]);
  });

  test("an unreachable API is reported without throwing", async () => {
    stubFetch(async () => {
      throw new Error("offline");
    });
    expect((await fetchKiroUsage("key")).message).toContain("unreachable");
  });
});

describe("fetchCommandCodeUsage", () => {
  const RESET_MS = 1_893_456_000_000;

  /** Answers by path (without host); anything not listed is a 404. */
  function stubPaths(answers: Record<string, unknown>): string[] {
    const calls: string[] = [];
    stubFetch(async (url) => {
      const path = url.replace("https://api.commandcode.ai", "");
      calls.push(path);
      const answer = answers[path];
      return typeof answer === "number"
        ? jsonResponse({}, answer)
        : jsonResponse(answer ?? {}, answer ? 200 : 404);
    });
    return calls;
  }

  const credits = {
    credits: { monthlyCredits: 5, purchasedCredits: 2, freeCredits: 0.5 },
    windowLimits: { fiveHour: { used: 1, cap: 4, resetAt: RESET_MS } },
  };

  test("uses /v1 with the organization of the key", async () => {
    const calls = stubPaths({
      "/v1/whoami?limits=1": { org: { id: "org_1" } },
      "/v1/billing/credits?orgId=org_1": credits,
      "/v1/billing/subscriptions?orgId=org_1": {
        data: { planId: "individual-pro-v1" },
      },
    });
    const result = await fetchCommandCodeUsage("key");
    expect(calls).toHaveLength(3);
    expect(result.plan).toBe("Pro");
    expect(result.quotas).toEqual([
      {
        name: "5-hour",
        used: 1,
        total: 4,
        resetAt: new Date(RESET_MS).toISOString(),
        kind: "window",
      },
      {
        name: "credit",
        used: 0,
        total: 7.5,
        resetAt: null,
        kind: "balance",
      },
    ]);
  });

  test("falls back to /alpha on 404, and whoami may fail", async () => {
    const calls = stubPaths({
      "/v1/whoami?limits=1": 500,
      "/alpha/billing/credits": credits,
      "/v1/billing/subscriptions": { data: { planId: "goat" } },
    });
    const result = await fetchCommandCodeUsage("key");
    expect(calls).toContain("/v1/billing/credits");
    expect(result.quotas).toHaveLength(2);
    expect(result.plan).toBe("GOAT");
  });

  test("an unknown plan id is shown as is", async () => {
    stubPaths({
      "/v1/billing/credits": credits,
      "/v1/billing/subscriptions": { data: { planId: "enterprise-x" } },
    });
    expect((await fetchCommandCodeUsage("key")).plan).toBe("enterprise-x");
  });

  test("a refused key gives a message and does not try /alpha", async () => {
    const calls = stubPaths({
      "/v1/whoami?limits=1": 401,
      "/v1/billing/credits": 401,
      "/v1/billing/subscriptions": 401,
    });
    const result = await fetchCommandCodeUsage("key");
    expect(calls.some((c) => c.startsWith("/alpha"))).toBe(false);
    expect(result.quotas).toEqual([]);
    expect(result.message).toContain("HTTP 401");
  });
});

test("an account is queried at its own provider's base URL", async () => {
  runMigrations();
  const provider = createProvider({
    name: "Kiro EU",
    transport: "kiro",
    baseUrl: "https://q.eu-central-1.amazonaws.com",
    prefix: "kiro-eu",
  });
  const account = addAccount(provider.id, { label: "eu", apiKey: "ksk" });
  const calls: string[] = [];
  stubFetch(async (url, init) => {
    calls.push(new URL(url).host);
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer ksk");
    return jsonResponse({}, 500);
  });

  const expected = {
    accountId: account.id,
    label: "eu",
    message: "Kiro usage request failed (HTTP 500).",
  };
  expect(await getProviderUsage(account.id)).toMatchObject(expected);
  expect(await getAllProviderUsage()).toMatchObject([expected]);
  expect(calls).toEqual([
    "q.eu-central-1.amazonaws.com",
    "q.eu-central-1.amazonaws.com",
  ]);
});

describe("quota kind classification", () => {
  test("Qoder rows are windows — they report a real used/total pair", () => {
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 120, total: 500 },
      orgResourcePackage: { used: 5, total: 50 },
    });

    expect(quotas.map((q) => q.kind)).toEqual(["window", "window"]);
  });

  test("every emitted Qoder row carries an explicit kind", () => {
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 1, total: 2 },
      orgResourcePackage: { used: 3, total: 4 },
    });

    // A row without `kind` would silently fall back to window rendering in the
    // UI, so the fetcher must always set it.
    for (const quota of quotas) {
      expect(quota.kind).toBeDefined();
    }
  });

  test("a window row always has a usable cap to measure against", () => {
    // The card only draws a progress bar when kind is window AND total > 0;
    // these rows are the input to that rule.
    const quotas = parseQoderUsageResponse({
      userQuota: { used: 10, total: 100 },
    });

    for (const quota of quotas) {
      if (quota.kind === "window") expect(quota.total).toBeGreaterThan(0);
    }
  });
});
