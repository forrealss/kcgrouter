import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";

import type { CanonicalRequest } from "../../types";
import { resolveQoderImages } from "../images";

const creds = { accessToken: "jt-img", userId: "u1", machineId: "m1" };
const model = { key: "ultimate" };

function dataUrl(bytes: number, mediaType = "image/png"): string {
  return `data:${mediaType};base64,${Buffer.alloc(bytes, 7).toString("base64")}`;
}

function request(...images: string[]): CanonicalRequest {
  return {
    messages: [
      {
        role: "user",
        content: images.map((image) => ({ type: "image", image })),
      },
    ],
    stream: true,
  };
}

async function parts(req: CanonicalRequest, config = model as object) {
  const out = await resolveQoderImages(req, creds, { ...model, ...config });
  return out.messages[0]?.content;
}

describe("resolveQoderImages", () => {
  const originalFetch = globalThis.fetch;
  const originalWarn = console.warn;
  let calls: { url: string; init: RequestInit }[] = [];

  function stubUpload(reply: () => Response): void {
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({ url: String(input), init: init ?? {} });
      return reply();
    }) as typeof fetch;
  }

  beforeEach(() => {
    calls = [];
    console.warn = mock(() => {});
  });
  afterEach(() => {
    globalThis.fetch = originalFetch;
    console.warn = originalWarn;
  });

  test("uploads a data URL once and sends the returned URL", async () => {
    stubUpload(() =>
      Response.json({ result: { imageUrls: ["https://oss.test/1.png"] } }),
    );
    const image = dataUrl(100);
    const uploaded = { type: "image", image: "https://oss.test/1.png" };
    expect(await parts(request(image, image))).toEqual([
      uploaded,
      uploaded,
    ] as never);

    expect(calls).toHaveLength(1);
    const { url, init } = calls[0] ?? { url: "", init: {} };
    expect(url).toStartWith(
      "https://api2.qoder.sh/algo/api/v2/image/upload?request_id=",
    );
    expect(init.method).toBe("PUT");
    const headers = init.headers as Record<string, string>;
    const body = init.body as Buffer;
    expect(headers["Cosy-Bodylength"]).toBe(String(body.length));
    const form = await new Response(new Uint8Array(body), {
      headers: { "Content-Type": headers["Content-Type"] ?? "" },
    }).formData();
    const file = form.get("file") as unknown as File;
    expect(file.name).toBe("image.png");
    expect(file.size).toBe(100);
  });

  test("a failed upload keeps a small image and notes a large one", async () => {
    stubUpload(() => new Response("no", { status: 403 }));
    const small = dataUrl(100);
    expect(await parts(request(small, dataUrl(600 * 1024)))).toEqual([
      { type: "image", image: small },
      { type: "text", text: "[image omitted: upload failed]" },
    ]);
  });

  test("a remote URL passes through; other data becomes a note", async () => {
    stubUpload(() => new Response("", { status: 500 }));
    const remote = "https://x.test/a.png";
    expect(
      await parts(request(remote, dataUrl(10, "application/pdf"))),
    ).toEqual([
      { type: "image", image: remote },
      { type: "text", text: "[image omitted: unsupported format]" },
    ]);
    expect(calls).toHaveLength(0);
  });

  test("a model without vision gets a note", async () => {
    stubUpload(() => new Response("", { status: 500 }));
    expect(await parts(request(dataUrl(10)), { is_vl: false })).toEqual([
      {
        type: "text",
        text: "[image omitted: this model does not accept images]",
      },
    ]);
    expect(calls).toHaveLength(0);
  });
});
