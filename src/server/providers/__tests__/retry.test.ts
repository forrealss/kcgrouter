import { afterAll, describe, expect, test } from "bun:test";
import {
  BUN_FETCH_TIMEOUT_MS,
  classifyError,
  fetchWithRetry,
  inBandError,
  LONG_REQUEST_TIMEOUT_MS,
  ProviderError,
  parseGoogleRetryMs,
  providerError,
  readRetryMeta,
} from "../retry";

const originalFetch = globalThis.fetch;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function installFetch(
  impl: (url: string, init: RequestInit) => Response | Promise<Response>,
): void {
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    Promise.resolve(impl(String(input), init ?? {}))) as typeof fetch;
}

afterAll(() => {
  globalThis.fetch = originalFetch;
});

const BASE_INIT = { method: "POST", headers: {}, body: "{}" } as const;

describe("fetchWithRetry", () => {
  test("retries a retryable status and succeeds", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls < 4) return jsonResponse(502, {});
      return jsonResponse(200, { ok: true });
    });

    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 502: { attempts: 3, delayMs: 0 } },
    });

    expect(calls).toBe(4); // 1 initial + 3 retries
    expect(res.ok).toBe(true);
  });

  test("stops retrying once the attempt budget is exhausted", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      return jsonResponse(502, { err: "boom" });
    });

    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 502: { attempts: 2, delayMs: 0 } },
    });

    expect(calls).toBe(3);
    expect(res.status).toBe(502);
  });

  test("retries transient network errors using the 502 rule", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls < 3) throw new TypeError("fetch failed");
      return jsonResponse(200, { ok: true });
    });

    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 502: { attempts: 3, delayMs: 0 } },
    });

    expect(calls).toBe(3);
    expect(res.ok).toBe(true);
  });

  test("throws a wrapped error after network retries are exhausted", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      throw new TypeError("fetch failed");
    });

    await expect(
      fetchWithRetry("https://x.test/chat", BASE_INIT, {
        providerName: "Test",
        retry: { 502: { attempts: 1, delayMs: 0 } },
      }),
    ).rejects.toThrow("Test API request failed after 2 attempt(s)");
    expect(calls).toBe(2);
  });

  test("carries retry metadata (status, retries) on the returned response", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls < 3) return jsonResponse(502, {});
      return jsonResponse(200, { ok: true });
    });

    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 502: { attempts: 3, delayMs: 0 } },
    });

    expect(res.ok).toBe(true);
    const meta = readRetryMeta(res);
    expect(meta).not.toBeNull();
    expect(meta?.status).toBe(200);
    expect(meta?.retries).toBe(2);
  });

  test("providerError surfaces status, Retry-After and retries", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls === 1) {
        return new Response("{}", {
          status: 429,
          headers: { "Retry-After": "30" },
        });
      }
      return jsonResponse(200, {});
    });

    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 502: { attempts: 2, delayMs: 0 } },
    });

    const err = providerError("Test", res, "too many");
    expect(err).toBeInstanceOf(Error);
    expect(err.message).toBe("Test API error 429: too many");
    expect(err.status).toBe(429);
    expect(err.retryAfterMs).toBe(30_000);
    expect(err.retries).toBe(0);
  });

  test("prefers the Retry-After header over the fixed delay", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls === 1) {
        return new Response("{}", {
          status: 503,
          headers: { "Retry-After": "1" },
        });
      }
      return jsonResponse(200, { ok: true });
    });

    const start = Date.now();
    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 503: { attempts: 1, delayMs: 0 } },
    });

    expect(calls).toBe(2);
    expect(res.ok).toBe(true);
    // Retry waited ~1s (the Retry-After hint) instead of the configured 0ms.
    expect(Date.now() - start).toBeGreaterThanOrEqual(900);
  });

  test("jitters the retry delay (±25%) so retries don't thundering-herd", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      if (calls === 1) return jsonResponse(503, {});
      return jsonResponse(200, { ok: true });
    });

    const start = Date.now();
    const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
      providerName: "Test",
      retry: { 503: { attempts: 1, delayMs: 1000 } },
    });

    expect(calls).toBe(2);
    expect(res.ok).toBe(true);
    // Jittered delay = 1000 * (0.75..1.25) → 750..1250ms. The upper bound is
    // kept generous so a loaded CI machine can't flake on timer overhead.
    const elapsed = Date.now() - start;
    expect(elapsed).toBeGreaterThanOrEqual(700);
    expect(elapsed).toBeLessThanOrEqual(1600);
  });

  test("does not retry non-retryable statuses like 429 or 401", async () => {
    for (const status of [429, 401]) {
      let calls = 0;
      installFetch(() => {
        calls++;
        return jsonResponse(status, {});
      });

      const res = await fetchWithRetry("https://x.test/chat", BASE_INIT, {
        providerName: "Test",
      });
      expect(calls).toBe(1);
      expect(res.status).toBe(status);
    }
  });

  test("propagates a caller abort without retrying", async () => {
    let calls = 0;
    installFetch(() => {
      calls++;
      return jsonResponse(502, {});
    });

    const ac = new AbortController();
    ac.abort();

    await expect(
      fetchWithRetry("https://x.test/chat", BASE_INIT, {
        providerName: "Test",
        signal: ac.signal,
      }),
    ).rejects.toThrow("aborted");
    expect(calls).toBe(0);
  });
});

describe("header timeouts", () => {
  const originalSetTimeout = globalThis.setTimeout;

  /** Fires the header timer at once and records every fetch call. */
  async function timeOut(timeoutMs: number | undefined) {
    const inits: (RequestInit & { timeout?: unknown })[] = [];
    installFetch((_url, init) => {
      inits.push(init);
      return new Promise((_resolve, reject) => {
        init.signal?.addEventListener("abort", () => reject(new Error("x")));
      });
    });
    const budget = timeoutMs ?? 60_000;
    globalThis.setTimeout = ((fn: () => void, ms?: number) =>
      originalSetTimeout(fn, ms === budget ? 1 : ms)) as typeof setTimeout;
    let message = "";
    try {
      await fetchWithRetry("https://x.test/chat?key=SECRET", BASE_INIT, {
        providerName: "Test",
        timeoutMs,
        retry: { 502: { attempts: 1, delayMs: 0 } },
      });
    } catch (err) {
      message = (err as Error).message;
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
    return { inits, message };
  }

  test("a long request is not replayed, and Bun's own timeout is off", async () => {
    const { inits, message } = await timeOut(LONG_REQUEST_TIMEOUT_MS);
    expect(inits).toHaveLength(1);
    expect(inits[0]?.timeout).toBe(false);
    expect(message).toBe(
      "Test API timeout: no response from https://x.test/chat",
    );
  });

  test("a long request whose body goes silent fails", async () => {
    let cancelled = false;
    installFetch(
      () =>
        new Response(
          new ReadableStream({
            start: (c) => c.enqueue(new TextEncoder().encode("a")),
            cancel: () => {
              cancelled = true;
            },
          }),
        ),
    );
    globalThis.setTimeout = ((fn: () => void, ms?: number) =>
      originalSetTimeout(
        fn,
        ms === BUN_FETCH_TIMEOUT_MS ? 5 : ms,
      )) as typeof setTimeout;
    try {
      const res = await fetchWithRetry("https://x.test", BASE_INIT, {
        providerName: "Test",
        timeoutMs: LONG_REQUEST_TIMEOUT_MS,
      });
      const reader = (res.body as ReadableStream<Uint8Array>).getReader();
      expect(new TextDecoder().decode((await reader.read()).value)).toBe("a");
      await expect(reader.read()).rejects.toThrow("body stalled");
      expect(cancelled).toBe(true);
    } finally {
      globalThis.setTimeout = originalSetTimeout;
    }
  });

  test("the default connect timeout still follows the 502 rule", async () => {
    const { inits, message } = await timeOut(undefined);
    expect(inits).toHaveLength(2);
    expect(inits[0]?.timeout).toBeUndefined();
    expect(message).not.toContain("SECRET");
  });
});

describe("Google retry hints", () => {
  const body = (details: unknown[], message = "") =>
    JSON.stringify({ error: { message, details } });

  test("reads retryDelay, the quota reset time and the message", () => {
    expect(parseGoogleRetryMs(body([{ retryDelay: "33s" }]))).toBe(33_000);
    expect(parseGoogleRetryMs(body([{ retryDelay: "1.5s" }]))).toBe(1_500);
    expect(parseGoogleRetryMs(`[${body([{ retryDelay: "2s" }])}]`)).toBe(2_000);
    expect(parseGoogleRetryMs(body([], "Quota will reset after 2m5s."))).toBe(
      125_000,
    );
    const reset = new Date(Date.now() + 60_000).toISOString();
    const fromReset = parseGoogleRetryMs(
      body([{ metadata: { quotaResetTimeStamp: reset } }]),
    );
    expect(fromReset).toBeGreaterThan(55_000);
    expect(fromReset).toBeLessThanOrEqual(60_000);
  });

  test("caps long waits and ignores unusable bodies", () => {
    const reset = new Date(Date.now() + 7_200_000).toISOString();
    expect(
      parseGoogleRetryMs(body([{ metadata: { quotaResetTimeStamp: reset } }])),
    ).toBe(240_000);
    for (const text of ["", "nope", "null", "[]", '{"error":"x"}', body([])]) {
      expect(parseGoogleRetryMs(text)).toBeNull();
    }
  });

  test("providerError uses the body only for 429/503 without a header", async () => {
    const text = body([{ retryDelay: "33s" }]);
    const hint = async (
      status: number,
      headers: Record<string, string> = {},
    ) => {
      installFetch(() => new Response(text, { status, headers }));
      const res = await fetchWithRetry("https://x.test", BASE_INIT, {
        providerName: "Test",
        retry: { 503: { attempts: 0, delayMs: 0 } },
      });
      return providerError("Test", res, text).retryAfterMs;
    };
    expect(await hint(429)).toBe(33_000);
    expect(await hint(503)).toBe(33_000);
    expect(await hint(400)).toBeNull();
    expect(await hint(429, { "Retry-After": "5" })).toBe(5_000);
  });
});

describe("classifyError", () => {
  const kind = (status: number, text = "") =>
    classifyError(providerError("Test", new Response(null, { status }), text));

  test("maps statuses to account health", () => {
    for (const s of [401, 402, 403]) expect(kind(s)).toBe("auth");
    for (const s of [429, 529]) expect(kind(s)).toBe("rate_limit");
    for (const s of [400, 404, 413, 422]) expect(kind(s)).toBe("request");
    for (const s of [408, 500, 502]) expect(kind(s)).toBe("server_error");
  });

  test("quota wording counts in a 4xx body but never in a 5xx one", () => {
    expect(kind(413, "rate_limit_exceeded: tokens per minute")).toBe(
      "rate_limit",
    );
    expect(kind(400, "Your credit balance is too low")).toBe("rate_limit");
    expect(kind(502, "upstream rate limit")).toBe("server_error");
  });

  test("Google reports a bad key as 400; only the field counts", () => {
    const text = (reason: string) =>
      JSON.stringify({
        error: { message: "API_KEY_INVALID", details: [{ reason }] },
      });
    expect(kind(400, text("API_KEY_INVALID"))).toBe("auth");
    expect(kind(400, text("OTHER"))).toBe("request");
  });

  test("a bad key or disabled account reported as 400 is an auth error", () => {
    for (const text of [
      '{"error":"Incorrect API key provided: xx."}',
      "This organization has been disabled.",
      "API key expired. Please renew the API key.",
    ]) {
      expect(kind(400, text)).toBe("auth");
    }
    expect(kind(400, "metadata.organization: unknown field")).toBe("request");
  });

  test("an adapter can override the kind", () => {
    const res = new Response(null, { status: 403 });
    const err = providerError("Test", res, "content_policy_refused", "request");
    expect(classifyError(err)).toBe("request");
  });

  test("works on recorded messages too", () => {
    expect(classifyError("OpenAI API error 404: no such model")).toBe(
      "request",
    );
    expect(classifyError("socket hang up")).toBe("server_error");
  });
});

describe("inBandError", () => {
  test("takes the status from the number or the error type", () => {
    const status = (error: unknown) => inBandError("Test", error).status;
    expect(status({ code: 429, message: "x" })).toBe(429);
    expect(status({ statusCode: 503, message: "x" })).toBe(503);
    expect(status({ type: "overloaded_error", message: "x" })).toBe(529);
    expect(status({ code: "rate_limit_exceeded" })).toBe(429);
    expect(status({ message: "x" })).toBe(502);
    expect(status("boom")).toBe(502);
  });

  test("keeps type and message, and reads Google hints", () => {
    const err = inBandError("Test", {
      code: 429,
      message: "slow down",
      details: [{ retryDelay: "10s" }],
    });
    expect(err).toBeInstanceOf(ProviderError);
    expect(err.message).toBe("Test API error 429: slow down");
    expect(err.retryAfterMs).toBe(10_000);
    expect(
      inBandError("Test", { type: "overloaded_error", message: "busy" })
        .message,
    ).toBe("Test API error 529: overloaded_error: busy");
  });
});
