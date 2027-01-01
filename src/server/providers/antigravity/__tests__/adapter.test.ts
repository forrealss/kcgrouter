import { afterEach, describe, expect, test } from "bun:test";
import { classifyError } from "../../retry";
import type { CanonicalRequest } from "../../types";
import { antigravityAdapter } from "../adapter";
import { ANTIGRAVITY_USER_AGENT } from "../config";
import { fetchAntigravityQuota } from "../quota";

const originalFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = originalFetch;
});

const req: CanonicalRequest = {
  messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
  stream: false,
};

/** Records the User-Agent of every request. */
function recordUserAgents(): (string | null)[] {
  const seen: (string | null)[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    seen.push(new Headers(init.headers).get("user-agent"));
    return Response.json({});
  }) as unknown as typeof fetch;
  return seen;
}

describe("antigravity adapter", () => {
  test("an account without a project fails before any request", async () => {
    const seen = recordUserAgents();
    for (const method of ["send", "sendStream"] as const) {
      const error = await antigravityAdapter[method](
        req,
        { apiKey: "tok", accountId: "a" },
        "gemini-pro-agent",
      ).then(
        () => null,
        (err) => err,
      );
      expect(error).toMatchObject({ status: 422 });
      // Not "request": the other accounts must still be tried.
      expect(classifyError(error)).toBe("auth");
    }
    expect(seen).toEqual([]);
  });

  test("chat and quota calls send the same current User-Agent", async () => {
    expect(ANTIGRAVITY_USER_AGENT).toMatch(/^antigravity\/hub\/\d+\.\d+\.\d+ /);

    const seen = recordUserAgents();
    const credential = { apiKey: "tok", accountId: "a", projectId: "p" };
    await antigravityAdapter.send(req, credential, "gemini-pro-agent");
    await antigravityAdapter.sendStream(req, credential, "gemini-pro-agent");
    await fetchAntigravityQuota("tok", "p");
    expect(seen.length).toBeGreaterThanOrEqual(5);
    expect(new Set(seen)).toEqual(new Set([ANTIGRAVITY_USER_AGENT]));
  });
});
