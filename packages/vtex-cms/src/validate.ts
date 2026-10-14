/**
 * Validate an entry against its published content type before committing it.
 *
 * The CP answers a bad commit with `VALIDATION_ERROR: Data is not valid, please check your input.`
 * and nothing else — no path, no field. Finding the offending section took a long bisect against a
 * scratch entry (#348). Running the same schema locally turns that into one line naming the path.
 *
 * ponytail: a hand-rolled subset of JSON Schema — `type`, `required`, `enum`, `properties`,
 * `items` (single schema) and `anyOf` — which is what the published content types use. Anything
 * else (`$ref`, `pattern`, `minItems`, `format`, `additionalProperties`, tuple `items`, …) is NOT
 * checked, and only a locale switch's `defaultCase` is validated, not its per-locale `cases` (a
 * switch with no `defaultCase` is not checked at all).
 * A clean result means "nothing this subset can see", not "the CP will accept it". Swap in a real
 * validator (ajv) if a rejection turns up that one of the skipped keywords would have caught.
 */

import { collectionToArray, unwrapValue } from "./authoring.ts";

type Schema = Record<string, unknown>;

export interface SchemaProblem {
  path: string;
  message: string;
}

/** Present, but in a form this subset cannot judge — counts for `required`, skipped otherwise. */
const UNCHECKED = Symbol("unchecked");

/**
 * The shape the schema describes: plain values and positional arrays. Authoring wraps every leaf in
 * a locale switch and every collection in `{values}` — validating that raw would flag every field.
 */
function plain(node: unknown): unknown {
  const v = unwrapValue(node);
  if (Array.isArray(v)) return v.map(plain);
  if (v && typeof v === "object") {
    const obj = v as Record<string, unknown>;
    // A switch with per-locale `cases` and no `defaultCase` is still a switch — the CP accepts it.
    // Unwrapped it would read as an object and fail `type: string`; it is not checked instead.
    if (obj.$fnType === "switch") return UNCHECKED;
    if (obj.values && typeof obj.values === "object") {
      return collectionToArray(obj)
        .sort((a, b) => ((a.$position as number) ?? 0) - ((b.$position as number) ?? 0))
        .map(plain);
    }
    return Object.fromEntries(Object.entries(obj).map(([k, x]) => [k, plain(x)]));
  }
  return v;
}

function typeOf(v: unknown): string {
  if (v === null) return "null";
  if (Array.isArray(v)) return "array";
  if (Number.isInteger(v)) return "integer";
  return typeof v;
}

function matchesType(v: unknown, type: unknown): boolean {
  const types = Array.isArray(type) ? type : [type];
  const actual = typeOf(v);
  return types.some((t) => t === actual || (t === "number" && actual === "integer"));
}

function check(value: unknown, schema: Schema, path: string, out: SchemaProblem[]): void {
  if (value === UNCHECKED) return;
  if (schema.type !== undefined && !matchesType(value, schema.type)) {
    out.push({ path, message: `expected ${[schema.type].flat().join("|")}, got ${typeOf(value)}` });
    return;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => e === value)) {
    out.push({
      path,
      message: `${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`,
    });
  }

  if (Array.isArray(schema.anyOf)) {
    const branches = schema.anyOf as Schema[];
    const key = (value as Record<string, unknown> | null)?.$componentKey;
    // Sections are a whitelist keyed by `$componentKey`: validating against the matching branch
    // names the real problem; "matches none of 40 schemas" would name nothing.
    const byKey =
      typeof key === "string" ? branches.find((b) => b.$componentKey === key) : undefined;
    if (byKey) check(value, byKey, path, out);
    else if (typeof key === "string" && branches.some((b) => b.$componentKey)) {
      out.push({ path, message: `${key} is not in this content type's section whitelist` });
    } else if (
      !branches.some((b) => {
        const probe: SchemaProblem[] = [];
        check(value, b, path, probe);
        return probe.length === 0;
      })
    ) {
      out.push({ path, message: `matches none of the ${branches.length} allowed shapes` });
    }
  }

  if (value && typeof value === "object" && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    const required = (schema.required as string[] | undefined) ?? [];
    for (const r of required) {
      if (obj[r] === undefined) out.push({ path, message: `missing required property "${r}"` });
    }
    const props = (schema.properties as Record<string, Schema> | undefined) ?? {};
    for (const [k, sub] of Object.entries(props)) {
      // `null` on an optional field reads as "not set" — flagging it as a wrong type would block
      // content the platform accepts.
      if (obj[k] === null && !required.includes(k)) continue;
      if (obj[k] !== undefined && sub && typeof sub === "object") {
        check(obj[k], sub, path ? `${path}.${k}` : k, out);
      }
    }
  }

  if (Array.isArray(value) && schema.items && typeof schema.items === "object") {
    value.forEach((item, i) => {
      const key = (item as Record<string, unknown> | null)?.$componentKey;
      check(
        item,
        schema.items as Schema,
        `${path}[${i}]${typeof key === "string" ? ` ${key}` : ""}`,
        out,
      );
    });
  }
}

/** Problems with `data` under `contentType`'s published schema; `[]` means none this subset sees. */
export function validateEntry(data: Record<string, unknown>, contentType: Schema): SchemaProblem[] {
  const out: SchemaProblem[] = [];
  check(plain(data), contentType, "", out);
  return out;
}
