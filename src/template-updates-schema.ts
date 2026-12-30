// Pure-TypeScript JSON Schema 2020-12 validator for Toha question batches.
//
// Runs inside Cloudflare Workers with `no_nodejs_compat` (zero `eval` or
// `new Function`). Translates Rust `\x{HHHH}` Unicode scalar escapes to
// ECMA-262 `\u{HHHH}` before compiling with V8 `new RegExp(pattern, "u")`,
// and safely defers any unsupported Rust-only regex feature to `toha` inside
// `update-template.yml` while still enforcing types, required fields, closed
// property keys, enums, lengths, and array bounds locally.

export interface NormalizedPattern {
  regex: RegExp | null;
  deferred: boolean;
}

export function normalizeRustRegex(pattern: string): NormalizedPattern {
  const translated = pattern.replace(/\\x\{([0-9a-fA-F]+)\}/g, "\\u{$1}");
  try {
    return { regex: new RegExp(translated, "u"), deferred: false };
  } catch {
    return { regex: null, deferred: true };
  }
}

export interface SchemaProperty {
  type?: string | string[];
  title?: string;
  description?: string;
  default?: unknown;
  examples?: unknown[];
  enum?: unknown[];
  anyOf?: SchemaProperty[];
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  items?: SchemaProperty;
  minItems?: number;
  maxItems?: number;
  uniqueItems?: boolean;
  "x-toha-type"?: string;
  "x-toha-multiline"?: boolean;
}

export interface BatchSchema {
  type?: string;
  properties?: Record<string, SchemaProperty>;
  required?: string[];
  additionalProperties?: boolean;
}

export type BatchValidationResult =
  | {
      ok: true;
      values: Record<string, unknown>;
      deferredRegexFields: string[];
    }
  | {
      ok: false;
      errors: Record<string, string>;
      undeclaredKeys: string[];
    };

export function isNullableProperty(prop: SchemaProperty): boolean {
  if (prop.type === "null") return true;
  if (Array.isArray(prop.type) && prop.type.includes("null")) return true;
  if (Array.isArray(prop.anyOf)) {
    return prop.anyOf.some((branch) => branch.type === "null");
  }
  return false;
}

export function effectiveProperty(prop: SchemaProperty): SchemaProperty {
  if (Array.isArray(prop.anyOf)) {
    const nonNull = prop.anyOf.find((branch) => branch.type !== "null");
    if (nonNull) {
      return {
        ...prop,
        ...nonNull,
        title: prop.title ?? nonNull.title,
        description: prop.description ?? nonNull.description,
        default: prop.default !== undefined ? prop.default : nonNull.default,
        examples: prop.examples ?? nonNull.examples,
        "x-toha-type": prop["x-toha-type"] ?? nonNull["x-toha-type"],
        "x-toha-multiline":
          prop["x-toha-multiline"] ?? nonNull["x-toha-multiline"],
      };
    }
  }
  return prop;
}

function primaryType(prop: SchemaProperty): string {
  const eff = effectiveProperty(prop);
  if (typeof eff.type === "string") return eff.type;
  if (Array.isArray(eff.type)) {
    return eff.type.find((t) => t !== "null") ?? "string";
  }
  if (eff["x-toha-type"] === "confirm") return "boolean";
  if (eff["x-toha-type"] === "multiselect") return "array";
  return "string";
}

function validateStringValue(
  value: unknown,
  eff: SchemaProperty,
  deferred: string[],
  key: string,
): string | null {
  if (typeof value !== "string") return "Expected a text value.";
  if (typeof eff.minLength === "number" && value.length < eff.minLength) {
    return `Must be at least ${eff.minLength} characters.`;
  }
  if (typeof eff.maxLength === "number" && value.length > eff.maxLength) {
    return `Must be at most ${eff.maxLength} characters.`;
  }
  if (Array.isArray(eff.enum) && !eff.enum.includes(value)) {
    return "Must be one of the allowed options.";
  }
  if (typeof eff.pattern === "string") {
    const compiled = normalizeRustRegex(eff.pattern);
    if (compiled.deferred) {
      deferred.push(key);
    } else if (compiled.regex && !compiled.regex.test(value)) {
      return "Does not match the required format.";
    }
  }
  return null;
}

export function validateBatchSubmission(
  schema: BatchSchema,
  submitted: Record<string, unknown>,
): BatchValidationResult {
  const properties = schema?.properties ?? {};
  const declaredKeys = new Set(Object.keys(properties));
  const requiredKeys = new Set(
    Array.isArray(schema?.required) ? schema.required : [],
  );

  const undeclaredKeys: string[] = [];
  for (const key of Object.keys(submitted)) {
    if (!declaredKeys.has(key)) {
      undeclaredKeys.push(key);
    }
  }
  if (undeclaredKeys.length > 0) {
    return {
      ok: false,
      errors: {
        _form: `Unexpected fields not in the current question batch: ${undeclaredKeys.join(", ")}.`,
      },
      undeclaredKeys,
    };
  }

  const values: Record<string, unknown> = {};
  const errors: Record<string, string> = {};
  const deferredRegexFields: string[] = [];

  for (const [key, rawProp] of Object.entries(properties)) {
    const nullable = isNullableProperty(rawProp);
    const eff = effectiveProperty(rawProp);
    const type = primaryType(rawProp);
    const required = requiredKeys.has(key);
    const raw = submitted[key];

    if (raw === undefined || raw === null) {
      if (required && !nullable) {
        errors[key] = "This field is required.";
      } else if (nullable) {
        values[key] = null;
      }
      continue;
    }

    if (type === "boolean") {
      if (typeof raw !== "boolean") {
        errors[key] = "Choose Yes or No.";
      } else {
        values[key] = raw;
      }
      continue;
    }

    if (type === "array") {
      if (!Array.isArray(raw)) {
        errors[key] = "Expected a list of values.";
        continue;
      }
      if (typeof eff.minItems === "number" && raw.length < eff.minItems) {
        errors[key] =
          `Provide at least ${eff.minItems} item${eff.minItems === 1 ? "" : "s"}.`;
        continue;
      }
      if (typeof eff.maxItems === "number" && raw.length > eff.maxItems) {
        errors[key] = `Provide at most ${eff.maxItems} items.`;
        continue;
      }
      if (eff.uniqueItems) {
        const seen = new Set<string>();
        let dup = false;
        for (const item of raw) {
          const serialized = JSON.stringify(item);
          if (seen.has(serialized)) {
            dup = true;
            break;
          }
          seen.add(serialized);
        }
        if (dup) {
          errors[key] = "Items must be unique.";
          continue;
        }
      }
      const itemSchema = eff.items ? effectiveProperty(eff.items) : undefined;
      let itemErr: string | null = null;
      if (itemSchema) {
        for (const item of raw) {
          itemErr = validateStringValue(
            item,
            itemSchema,
            deferredRegexFields,
            key,
          );
          if (itemErr) break;
        }
      }
      if (itemErr) {
        errors[key] = itemErr;
      } else {
        values[key] = raw;
      }
      continue;
    }

    if (type === "string") {
      if (raw === "" && nullable && !required) {
        values[key] = null;
        continue;
      }
      const err = validateStringValue(raw, eff, deferredRegexFields, key);
      if (err) {
        errors[key] = err;
      } else {
        values[key] = raw;
      }
      continue;
    }

    values[key] = raw;
  }

  if (Object.keys(errors).length > 0) {
    return { ok: false, errors, undeclaredKeys: [] };
  }
  return { ok: true, values, deferredRegexFields };
}

/**
 * Parses URL-encoded HTML form submission into typed values matching the
 * declared batch schema properties. Any undeclared non-control field names
 * are preserved on the returned object so `validateBatchSubmission` rejects
 * them with 422.
 */
export function parseBatchFormData(
  schema: BatchSchema,
  formData: FormData,
): Record<string, unknown> {
  const properties = schema?.properties ?? {};
  const result: Record<string, unknown> = {};

  const seenFields = new Set<string>();
  for (const key of formData.keys()) {
    if (key === "_csrf" || key === "_round") continue;
    seenFields.add(key);
  }

  // Flag any undeclared form field names
  for (const field of seenFields) {
    const baseKey = field.endsWith("[]") ? field.slice(0, -2) : field;
    if (!(baseKey in properties)) {
      result[baseKey] = formData.get(field);
    }
  }

  for (const [key, rawProp] of Object.entries(properties)) {
    const nullable = isNullableProperty(rawProp);
    const type = primaryType(rawProp);
    const eff = effectiveProperty(rawProp);

    if (type === "boolean") {
      const val = formData.get(key);
      if (val === "true") result[key] = true;
      else if (val === "false") result[key] = false;
      else if (nullable) result[key] = null;
      continue;
    }

    if (type === "array") {
      const arrayField = formData.has(`${key}[]`) ? `${key}[]` : key;
      const entries = formData
        .getAll(arrayField)
        .map((v) => String(v))
        .filter((v) => v.length > 0);
      if (
        entries.length === 0 &&
        !formData.has(`${key}[]`) &&
        !formData.has(key)
      ) {
        result[key] = [];
      } else if (
        eff["x-toha-type"] !== "multiselect" &&
        entries.length === 1 &&
        entries[0].includes("\n") &&
        !formData.has(`${key}[]`)
      ) {
        // Textarea fallback when JS is disabled for looped text inputs
        result[key] = entries[0]
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter((line) => line.length > 0);
      } else {
        result[key] = entries;
      }
      continue;
    }

    const raw = formData.get(key);
    if (raw === null) {
      if (nullable) result[key] = null;
    } else {
      const str = String(raw);
      if (str === "" && nullable) {
        result[key] = null;
      } else {
        result[key] = str;
      }
    }
  }

  return result;
}
