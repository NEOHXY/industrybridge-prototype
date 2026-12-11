// Small JSON-schema check for llm() output: type, required, properties, items, enum.
// Enough for agent outputs; not a full JSON Schema implementation.

export type Schema = {
  type?: "object" | "array" | "string" | "number" | "integer" | "boolean" | "null";
  properties?: Record<string, Schema>;
  required?: string[];
  items?: Schema;
  enum?: unknown[];
  minimum?: number;
  maximum?: number;
  description?: string;
};

export function validate(value: unknown, schema: Schema, path = "$"): string | null {
  if (schema.enum && !schema.enum.some((e) => e === value)) return `${path} must be one of ${JSON.stringify(schema.enum)}`;
  switch (schema.type) {
    case undefined: break;
    case "object": {
      if (typeof value !== "object" || value === null || Array.isArray(value)) return `${path} must be an object`;
      const o = value as Record<string, unknown>;
      for (const k of schema.required ?? []) if (!(k in o)) return `${path}.${k} is missing`;
      for (const [k, s] of Object.entries(schema.properties ?? {})) {
        if (k in o) { const e = validate(o[k], s, `${path}.${k}`); if (e) return e; }
      }
      break;
    }
    case "array": {
      if (!Array.isArray(value)) return `${path} must be an array`;
      if (schema.items) for (let i = 0; i < value.length; i++) {
        const e = validate(value[i], schema.items, `${path}[${i}]`); if (e) return e;
      }
      break;
    }
    case "integer":
      if (!Number.isInteger(value)) return `${path} must be an integer`;
      break;
    case "number":
      if (typeof value !== "number" || !Number.isFinite(value)) return `${path} must be a number`;
      break;
    case "null":
      if (value !== null) return `${path} must be null`;
      break;
    default:
      if (typeof value !== schema.type) return `${path} must be a ${schema.type}`;
  }
  if (typeof value === "number") {
    if (schema.minimum !== undefined && value < schema.minimum) return `${path} must be >= ${schema.minimum}`;
    if (schema.maximum !== undefined && value > schema.maximum) return `${path} must be <= ${schema.maximum}`;
  }
  return null;
}

/** Pulls JSON out of a model reply that may wrap it in ```json fences or prose. */
export function extractJson(text: string): unknown {
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  const body = (fenced ? fenced[1] : text).trim();
  try { return JSON.parse(body); } catch { /* fall through */ }
  const start = body.search(/[{[]/);
  const end = Math.max(body.lastIndexOf("}"), body.lastIndexOf("]"));
  if (start >= 0 && end > start) return JSON.parse(body.slice(start, end + 1));
  throw new Error("no JSON found");
}
