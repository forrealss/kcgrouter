/**
 * JSON-Schema sanitization for Antigravity (Google Cloud Code).
 *
 * Port of 9router's open-sse/translator/formats/gemini.js
 * (`cleanJSONSchemaForAntigravity`). Cloud Code validates tool parameters
 * against Gemini's proto `Schema`, which has no field for most JSON-Schema
 * keywords — a single unknown keyword rejects the whole request with
 * 400 "Unknown name ...: Cannot find field". Complex schemas are flattened
 * and everything outside the proto's fields is dropped.
 */

type Schema = Record<string, unknown>;

/** Default no-op schema for tools without parameters (Google rejects those). */
export function defaultParameterSchema(): Schema {
  return {
    type: "object",
    properties: {
      reason: {
        type: "string",
        description: "Brief explanation of why you are calling this tool",
      },
    },
    required: ["reason"],
  };
}

const SCHEMA_TYPES = new Set([
  "string",
  "number",
  "integer",
  "boolean",
  "object",
  "array",
]);

/** An allowlist, because tools bring any number of vendor keywords. */
const SCHEMA_FIELDS = new Set([
  "type",
  "description",
  "enum",
  "items",
  "properties",
  "required",
  "nullable",
  "minimum",
  "maximum",
  "pattern",
  "propertyOrdering",
]);

function isSchema(value: unknown): value is Schema {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** A `properties` map holds child schemas; it is never a schema itself. */
function forEachSubschema(
  schema: Schema,
  visit: (child: unknown) => void,
): void {
  if (isSchema(schema.properties)) {
    Object.values(schema.properties).forEach(visit);
  }
  if (isSchema(schema.items)) visit(schema.items);
  for (const key of ["allOf", "anyOf", "oneOf", "prefixItems"]) {
    const variants = schema[key];
    if (Array.isArray(variants)) variants.forEach(visit);
  }
}

/** Merge `allOf` branches into the parent schema, whose own fields win. */
function mergeAllOf(record: unknown): void {
  if (!isSchema(record)) return;

  if (Array.isArray(record.allOf)) {
    const merged: Schema = {};
    for (const branch of record.allOf as Schema[]) {
      if (!isSchema(branch)) continue;
      mergeAllOf(branch);
      for (const [key, value] of Object.entries(branch)) {
        if (key !== "properties" && key !== "required") record[key] ??= value;
      }
      if (branch.properties) {
        merged.properties = {
          ...((merged.properties as Schema) ?? {}),
          ...(branch.properties as Schema),
        };
      }
      if (Array.isArray(branch.required)) {
        merged.required = [
          ...((merged.required as string[]) ?? []),
          ...(branch.required as string[]).filter(
            (req) => !((merged.required as string[]) ?? []).includes(req),
          ),
        ];
      }
    }

    delete record.allOf;
    if (merged.properties) {
      record.properties = {
        ...((record.properties as Schema) ?? {}),
        ...(merged.properties as Schema),
      };
    }
    if (merged.required) {
      record.required = [
        ...((record.required as string[]) ?? []),
        ...(merged.required as string[]),
      ];
    }
  }

  forEachSubschema(record, mergeAllOf);
}

/** Pick the richest variant from anyOf/oneOf (objects > arrays > scalars). */
function selectBest(items: Schema[]): number {
  let bestIdx = 0;
  let bestScore = -1;

  for (let i = 0; i < items.length; i++) {
    const item = items[i];
    if (!item || typeof item !== "object") continue;
    let score = 0;
    if (item.type === "object" || item.properties) score = 3;
    else if (item.type === "array" || item.items) score = 2;
    else if (item.type && item.type !== "null") score = 1;

    if (score > bestScore) {
      bestScore = score;
      bestIdx = i;
    }
  }
  return bestIdx;
}

/** Flatten anyOf/oneOf to the best single variant (Gemini can't express unions). */
function flattenAnyOfOneOf(record: unknown): void {
  if (!isSchema(record)) return;

  for (const key of ["anyOf", "oneOf"] as const) {
    const variants = record[key];
    if (Array.isArray(variants) && variants.length > 0) {
      const nonNull = (variants as Schema[]).filter(
        (s) => s && typeof s === "object" && s.type !== "null",
      );
      if (nonNull.length > 0) {
        const selected = nonNull[selectBest(nonNull)] ?? {};
        delete record[key];
        Object.assign(record, selected);
      }
    }
  }

  forEachSubschema(record, flattenAnyOfOneOf);
}

/** `type: ["string", "null"]` → first concrete type (Gemini proto-style). */
function flattenTypeArrays(record: unknown): void {
  if (!isSchema(record)) return;
  if (Array.isArray(record.type)) {
    const nonNull = (record.type as unknown[]).filter((t) => t !== "null");
    record.type = nonNull.length > 0 ? nonNull[0] : "string";
  }
  forEachSubschema(record, flattenTypeArrays);
}

/** prefixItems (tuple) → items — Gemini cannot express tuples. */
function convertPrefixItems(record: unknown): void {
  if (!isSchema(record)) return;

  if (Array.isArray(record.prefixItems) && record.prefixItems.length > 0) {
    const variants = (record.prefixItems as Schema[]).filter(
      (s) => s && typeof s === "object" && s.type !== "null",
    );
    if (!record.items && variants.length === 1) {
      record.items = variants[0];
    } else if (!record.items && variants.length > 1) {
      record.items = { anyOf: variants };
    }
    delete record.prefixItems;
  }

  forEachSubschema(record, convertPrefixItems);
}

/** Keep only what the Gemini schema proto knows, with values it accepts. */
function finalizeSchema(schema: Schema): void {
  const enumValues = Array.isArray(schema.enum)
    ? schema.enum
    : schema.const !== undefined
      ? [schema.const]
      : null;
  const declaredType =
    typeof schema.type === "string" ? schema.type.toLowerCase() : "";
  const isEmpty = !Object.keys(schema).some((key) => SCHEMA_FIELDS.has(key));

  let type = "string";
  if (SCHEMA_TYPES.has(declaredType)) type = declaredType;
  else if (isSchema(schema.properties)) type = "object";
  else if (isSchema(schema.items)) type = "array";
  else if (!enumValues && isEmpty) type = "object";
  schema.type = type;

  for (const key of Object.keys(schema)) {
    if (!SCHEMA_FIELDS.has(key)) delete schema[key];
  }
  if (typeof schema.description !== "string") delete schema.description;
  if (typeof schema.nullable !== "boolean") delete schema.nullable;

  // Gemini has no const, and enum only for strings that are not empty.
  const allowed = (enumValues ?? []).filter((v) => v !== null && v !== "");
  if (type === "string" && allowed.length > 0) {
    schema.enum = allowed.map(String);
  } else delete schema.enum;
  if (type !== "string" || typeof schema.pattern !== "string") {
    delete schema.pattern;
  }
  const isNumeric = type === "number" || type === "integer";
  for (const bound of ["minimum", "maximum"]) {
    if (!isNumeric || !Number.isFinite(schema[bound])) delete schema[bound];
  }

  if (type === "array") {
    // Gemini requires `items` on every array.
    const items =
      isSchema(schema.items) && Object.keys(schema.items).length > 0
        ? schema.items
        : { type: "string" };
    schema.items = items;
    finalizeSchema(items);
  } else delete schema.items;

  if (type !== "object") {
    delete schema.properties;
    delete schema.required;
    delete schema.propertyOrdering;
    return;
  }

  const properties = isSchema(schema.properties) ? schema.properties : {};
  if (Object.keys(properties).length === 0) {
    delete schema.propertyOrdering;
    Object.assign(schema, defaultParameterSchema());
    return;
  }
  for (const [name, child] of Object.entries(properties)) {
    if (isSchema(child)) finalizeSchema(child);
    else properties[name] = { type: "string" };
  }
  for (const field of ["required", "propertyOrdering"]) {
    const names = Array.isArray(schema[field]) ? schema[field] : [];
    const known = [...new Set(names)].filter(
      (name) => typeof name === "string" && Object.hasOwn(properties, name),
    );
    if (known.length > 0) schema[field] = known;
    else delete schema[field];
  }
}

/**
 * Clean a tool parameter schema for Google. Works on a copy, because the
 * canonical request is reused when another provider takes over. Non-object
 * input degrades to the default `reason` schema.
 */
export function cleanJSONSchemaForAntigravity(schema: unknown): Schema {
  if (!isSchema(schema)) return defaultParameterSchema();
  const cleaned = structuredClone(schema);

  mergeAllOf(cleaned);
  convertPrefixItems(cleaned);
  flattenAnyOfOneOf(cleaned);
  flattenTypeArrays(cleaned);
  finalizeSchema(cleaned);

  return cleaned;
}
