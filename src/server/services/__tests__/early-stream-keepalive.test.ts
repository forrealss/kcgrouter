import { describe, expect, test } from "bun:test";
import { withEarlyStreamKeepalive } from "../early-stream-keepalive";

async function late(response: Response, errorEvent?: string): Promise<string> {
  const res = await withEarlyStreamKeepalive(
    Bun.sleep(20).then(() => response),
    { thresholdMs: 1, errorEvent, doneFrame: null },
  );
  return res.text();
}

describe("withEarlyStreamKeepalive", () => {
  const body = {
    error: { type: "invalid_request_error", message: "too long" },
  };

  test("forwards a late JSON error instead of a fixed message", async () => {
    const raw = await late(Response.json(body, { status: 400 }));
    expect(raw.endsWith(`\n\ndata: ${JSON.stringify(body)}\n\n`)).toBe(true);
  });

  test("names the SSE event for Anthropic clients", async () => {
    const raw = await late(Response.json(body, { status: 400 }), "error");
    expect(raw).toContain(`event: error\ndata: ${JSON.stringify(body)}\n\n`);
  });

  test("falls back to the fixed frame for a non-JSON body", async () => {
    const raw = await late(new Response("oops", { status: 500 }));
    expect(raw).toContain("Upstream stream failed before completion.");
  });
});
