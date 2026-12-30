import { afterEach, describe, expect, test } from "bun:test";
import { fetchCommandCodeModels } from "../model-catalog";

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function stubFetch(body: unknown, status = 200): string[] {
  const urls: string[] = [];
  globalThis.fetch = (async (url: string) => {
    urls.push(url);
    return new Response(JSON.stringify(body), { status });
  }) as unknown as typeof fetch;
  return urls;
}

describe("fetchCommandCodeModels", () => {
  test("keeps the models the adapter can call", async () => {
    const urls = stubFetch({
      data: [
        {
          id: "zai-org/GLM-5.4",
          name: "GLM-5.4",
          context_length: 1_000_000,
          supported_endpoints: ["/chat/completions", "/responses"],
        },
        { id: "claude-sonnet-5-6", supported_endpoints: ["/messages"] },
        { id: "x/responses-only", supported_endpoints: ["/responses"] },
        { id: "x/messages-only", supported_endpoints: ["/messages"] },
        { id: "x/unknown" },
      ],
    });

    expect(await fetchCommandCodeModels("https://proxy.example/")).toEqual([
      { id: "zai-org/GLM-5.4", name: "GLM-5.4", contextLength: 1_000_000 },
      { id: "claude-sonnet-5-6", name: "claude-sonnet-5-6" },
    ]);
    expect(urls).toEqual(["https://proxy.example/provider/v1/models"]);
  });

  test("throws when the catalog is unavailable or empty", async () => {
    stubFetch({}, 500);
    await expect(fetchCommandCodeModels()).rejects.toThrow("HTTP 500");
    stubFetch({ data: [] });
    await expect(fetchCommandCodeModels()).rejects.toThrow("no models");
  });
});
