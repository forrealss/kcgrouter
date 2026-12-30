/**
 * Qoder takes images as URLs: the official client uploads the bytes first and
 * sends the returned URL. Clients of kcgrouter send data URLs, so upload those
 * before the payload is built.
 */

import { randomUUID } from "node:crypto";

import { parseDataUrl } from "../helpers";
import type { CanonicalContentPart, CanonicalRequest } from "../types";
import {
  QODER_CHAT_BASE,
  QODER_CHAT_BASE_ALT,
  QODER_IMAGE_UPLOAD_PATH,
} from "./constants";
import { buildCosyHeaders } from "./cosy";
import {
  isQoderJobToken,
  type QoderModelConfig,
  type ResolvedQoderCredential,
} from "./model-catalog";

const UPLOAD_TIMEOUT_MS = 30_000;
const MAX_UPLOAD_BYTES = 10 * 1024 * 1024;
/** An image that could not be uploaded is sent inline up to this size. */
const MAX_INLINE_BYTES = 512 * 1024;

function omitted(reason: string): CanonicalContentPart {
  return { type: "text", text: `[image omitted: ${reason}]` };
}

async function uploadImage(
  bytes: Buffer,
  mediaType: string,
  creds: ResolvedQoderCredential,
): Promise<string> {
  const base = isQoderJobToken(creds.accessToken)
    ? QODER_CHAT_BASE_ALT
    : QODER_CHAT_BASE;
  const url = `${base}${QODER_IMAGE_UPLOAD_PATH}?request_id=${randomUUID()}`;

  // Serialize the form here: the signature needs the exact body.
  const form = new FormData();
  const extension = mediaType.slice("image/".length).replace(/\W.*$/, "");
  form.append(
    "file",
    new Blob([new Uint8Array(bytes)], { type: mediaType }),
    `image.${extension}`,
  );
  const encoded = new Response(form);
  const contentType = encoded.headers.get("content-type") ?? "";
  const body = Buffer.from(await encoded.arrayBuffer());

  const res = await fetch(url, {
    method: "PUT",
    headers: {
      // This endpoint signs the body length instead of the body.
      ...buildCosyHeaders(
        body,
        url,
        { ...creds, authToken: creds.accessToken },
        String(body.length),
      ),
      Accept: "application/json",
      "Accept-Encoding": "identity",
      "Content-Type": contentType,
      "AI-CLIENT-TIMESTAMP": String(Math.floor(Date.now() / 1000)),
    },
    body,
    signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);

  const json = (await res.json()) as Record<string, unknown>;
  const result = (json.result ?? json) as {
    imageUrls?: unknown[];
    imageUrl?: unknown;
    url?: unknown;
  };
  const uploaded = [result.imageUrls?.[0], result.imageUrl, result.url].find(
    (value): value is string => typeof value === "string" && value !== "",
  );
  if (!uploaded) throw new Error("no image URL in the response");
  return uploaded;
}

async function resolveImage(
  image: string,
  creds: ResolvedQoderCredential,
): Promise<CanonicalContentPart> {
  if (/^https?:\/\//i.test(image)) return { type: "image", image };
  const parsed = parseDataUrl(image);
  if (!parsed?.mediaType.startsWith("image/")) {
    return omitted("unsupported format");
  }
  const bytes = Buffer.from(parsed.data, "base64");
  if (bytes.length > MAX_UPLOAD_BYTES) return omitted("larger than 10 MB");
  try {
    return {
      type: "image",
      image: await uploadImage(bytes, parsed.mediaType, creds),
    };
  } catch (err) {
    console.warn(
      `[Qoder] Image upload failed: ${err instanceof Error ? err.message : err}`,
    );
    return bytes.length <= MAX_INLINE_BYTES
      ? { type: "image", image }
      : omitted("upload failed");
  }
}

/**
 * Replace every image of the request with one Qoder can read, or with a short
 * note so the model knows that an image is missing.
 */
export async function resolveQoderImages(
  req: CanonicalRequest,
  creds: ResolvedQoderCredential,
  modelConfig: QoderModelConfig,
): Promise<CanonicalRequest> {
  // History often repeats an image; upload each one once per request.
  const resolved = new Map<string, Promise<CanonicalContentPart>>();
  const resolve = (image: string) => {
    if (modelConfig.is_vl === false) {
      return omitted("this model does not accept images");
    }
    let part = resolved.get(image);
    if (!part) {
      part = resolveImage(image, creds);
      resolved.set(image, part);
    }
    return part;
  };

  const messages = await Promise.all(
    req.messages.map(async (m) => ({
      ...m,
      content: await Promise.all(
        m.content.map((p) => (p.type === "image" ? resolve(p.image) : p)),
      ),
    })),
  );
  return { ...req, messages };
}
