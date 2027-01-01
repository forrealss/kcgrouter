/**
 * Schema sanitization and tool conversion for Kiro.
 *
 * Kiro/CodeWhisperer rejects certain JSON-Schema keywords and enforces
 * strict tool-name length limits. This module handles all pre-flight
 * sanitization before the payload is assembled.
 */
import { createHash } from "node:crypto";
import type { CanonicalToolDefinition } from "../types";
import {
  type KiroImage,
  MAX_TOOL_DESCRIPTION_LENGTH,
  MAX_TOOL_NAME_LENGTH,
  SCHEMA_STRIP_KEYS,
} from "./types";

type JsonObject = Record<string, unknown>;

export function isPlainObject(value: unknown): value is JsonObject {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

/**
 * Recursively drops unsupported schema keys and empty `required` arrays. Keys
 * of a `properties` map are parameter names, not keywords, so they are kept.
 */
export function stripSchemaKeys(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(stripSchemaKeys);
  if (!isPlainObject(value)) return value;

  const cleaned: JsonObject = {};
  for (const [key, val] of Object.entries(value)) {
    if (SCHEMA_STRIP_KEYS.has(key)) continue;
    if (key === "required" && Array.isArray(val) && val.length === 0) continue;
    const isNameMap = key === "properties" || key === "patternProperties";
    cleaned[key] =
      isNameMap && isPlainObject(val)
        ? Object.fromEntries(
            Object.entries(val).map(([name, sub]) => [
              name,
              stripSchemaKeys(sub),
            ]),
          )
        : stripSchemaKeys(val);
  }
  return cleaned;
}

/**
 * Collects the parameters of a root schema, including those declared in its
 * allOf/oneOf/anyOf branches (Kiro rejects these keywords). A name required by
 * every oneOf/anyOf branch stays required.
 */
function collectParameters(schema: unknown): {
  properties: JsonObject;
  required: Set<unknown>;
} {
  const root = isPlainObject(schema) ? schema : {};
  let properties = isPlainObject(root.properties) ? root.properties : {};
  const required = new Set<unknown>(
    Array.isArray(root.required) ? root.required : [],
  );

  for (const key of ["allOf", "oneOf", "anyOf"]) {
    const union = root[key];
    if (!Array.isArray(union)) continue;
    const branches = union.map(collectParameters);
    for (const branch of branches) {
      properties = { ...branch.properties, ...properties };
      for (const name of branch.required) {
        if (key === "allOf" || branches.every((b) => b.required.has(name))) {
          required.add(name);
        }
      }
    }
  }
  return { properties, required };
}

/** Other models answer 400 IMAGE_FORMAT_UNSUPPORTED or are unconfirmed. */
export function modelSupportsImages(model: string): boolean {
  return /claude|kimi-k3/.test(model);
}

/**
 * Converts a `data:image/<fmt>;base64,<bytes>` URL into a Kiro image.
 * Remote http(s) URLs are not supported by Kiro and return null.
 */
export function dataUrlToKiroImage(url: string): KiroImage | null {
  const match = /^data:image\/([a-z0-9.+-]+);base64,(.+)$/is.exec(url.trim());
  if (!match?.[1] || !match[2]) return null;
  let format = match[1].toLowerCase();
  if (format === "jpg") format = "jpeg";
  return { format, source: { bytes: match[2] } };
}

/** Wraps system instructions in Kiro's expected format. */
export function wrapSystemMessage(content: string): string {
  return `[Context: System instructions]\n\n<system-reminder>\n${content}\n</system-reminder>`;
}

/**
 * Kiro only accepts lowercase, undated ids with a dotted version:
 * `claude-sonnet-4-5-20250929` becomes `claude-sonnet-4.5`.
 */
export function normalizeModelId(model: string): string {
  let id = model.toLowerCase();
  if (id.startsWith("claude-")) id = id.replace(/-\d{8}$/, "");
  return id.replace(
    /^(claude-(?:opus|sonnet|haiku|fable)-\d+)-(\d{1,2})$/,
    "$1.$2",
  );
}

/**
 * Kiro rejects tool names longer than 64 chars. Truncated with a hash, so the
 * same tool always maps to the same wire name.
 */
export function toKiroToolName(name: string): string {
  if (name.length <= MAX_TOOL_NAME_LENGTH) return name;
  const hash = createHash("sha256").update(name).digest("hex").slice(0, 7);
  return `${name.slice(0, 56)}_${hash}`;
}

/** Converts CanonicalToolDefinitions to Kiro's wire format. */
export function convertTools(
  tools: CanonicalToolDefinition[],
): Record<string, unknown>[] {
  return tools.map((t) => {
    const { properties, required } = collectParameters(t.parameters);
    const schema = stripSchemaKeys({
      ...(isPlainObject(t.parameters) ? t.parameters : {}),
      type: "object",
      properties,
    }) as JsonObject;
    // Kiro expects the `required` key on the top-level schema, even when empty.
    schema.required = [...required].filter(
      (name) => typeof name === "string" && Object.hasOwn(properties, name),
    );

    return {
      toolSpecification: {
        name: toKiroToolName(t.name),
        description: (t.description || `Tool: ${t.name}`).slice(
          0,
          MAX_TOOL_DESCRIPTION_LENGTH,
        ),
        inputSchema: { json: schema },
      },
    };
  });
}
