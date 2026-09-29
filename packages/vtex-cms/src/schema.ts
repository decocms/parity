/**
 * What the published schema allows, versus what the repo thinks it allows.
 *
 * A section only shows up in the Admin — and only renders — after its schema is uploaded. A repo
 * can be a release ahead: the component exists in code and in `cms/faststore/`, the account has
 * never seen it. Committing content that uses it then succeeds and renders nothing, which is the
 * worst failure mode available: silent.
 */

import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join } from "node:path";
import type { CmsContentType, SchemaVersionRow } from "./client.ts";

/**
 * Component keys a content type accepts, read from the published schema. Deliberately regex-free:
 * the registry hands back real JSON.
 */
export function publishedComponentKeys(contentType: CmsContentType | undefined): string[] {
  const items = (contentType?.properties?.sections as Record<string, unknown> | undefined)?.items as
    | Record<string, unknown>
    | undefined;
  const anyOf = (items?.anyOf ?? []) as Record<string, unknown>[];
  return anyOf.map((s) => String(s.$componentKey ?? "")).filter(Boolean);
}

/**
 * The same list as the repo declares it, from `cms/faststore/pages/cms_content_type__*.jsonc`.
 *
 * Those files are JSONC with trailing commas, so they are scanned rather than parsed — pulling in
 * a JSON5 dependency to read one array of `$ref` strings is not worth it.
 */
export function localComponentKeys(repoDir: string, contentType: string): string[] | null {
  const dir = join(repoDir, "cms", "faststore", "pages");
  if (!existsSync(dir)) return null;
  const wanted = `cms_content_type__${contentType.toLowerCase()}.jsonc`;
  const file = readdirSync(dir).find((f) => f.toLowerCase() === wanted);
  if (!file) return null;
  const raw = readFileSync(join(dir, file), "utf8");
  // Scoped to the sections whitelist: the `$extends` at the top of the file also points at
  // `#/components/base-page-template`, which is inheritance, not a section anyone can add.
  const start = raw.indexOf('"sections"');
  if (start < 0) return [];
  return [...raw.slice(start).matchAll(/"#\/components\/([A-Za-z0-9_-]+)"/g)]
    .map((m) => m[1] ?? "")
    .filter(Boolean);
}

export interface SchemaDrift {
  contentType: string;
  missingOnAccount: string[];
  missingInRepo: string[];
}

/**
 * `missingOnAccount` is the one that bites: the repo ships a section the account cannot render.
 * `missingInRepo` is usually a core component the repo never overrode, so it is reported but not
 * treated as a failure.
 */
export function schemaDrift(
  published: Record<string, CmsContentType>,
  repoDir: string
): SchemaDrift[] {
  const drift: SchemaDrift[] = [];
  for (const [contentType, schema] of Object.entries(published)) {
    const local = localComponentKeys(repoDir, contentType);
    if (!local) continue;
    const remote = publishedComponentKeys(schema);
    const missingOnAccount = local.filter((k) => !remote.includes(k));
    const missingInRepo = remote.filter((k) => !local.includes(k));
    if (missingOnAccount.length > 0 || missingInRepo.length > 0) {
      drift.push({ contentType, missingOnAccount, missingInRepo });
    }
  }
  return drift;
}

/** Component keys used by an entry that the account would not render. */
export function unrenderableSections(
  usedKeys: string[],
  contentType: CmsContentType | undefined
): string[] {
  const allowed = publishedComponentKeys(contentType);
  if (allowed.length === 0) return [];
  return [...new Set(usedKeys.filter((k) => !allowed.includes(k)))];
}

/**
 * Strip comments and trailing commas so `JSON.parse` can read a `.jsonc` file.
 *
 * This scans rather than running regexes over the raw text, because **it has to know when it is
 * inside a string literal**. The regex version (`raw.replace(/\/\/.*$/gm, "")`) treated the `//` in
 * a URL as the start of a comment and truncated the line, leaving an unterminated string — which
 * surfaced as a baffling "Bad control character in string literal" on a file `JSON.parse` accepts
 * unaided (#399). FastStore's own generated base schema carries
 * `"... a full URL (e.g., \`https://example.com/publisher\`)"`, so this reached every project.
 *
 * Trailing commas are handled in the same pass for the same reason: `"note": "foo, }"` would
 * otherwise be rewritten inside the string.
 *
 * Still not a general JSONC parser — no unicode escapes, no single-quoted strings — but it is now
 * wrong only on input that `JSON.parse` would reject anyway.
 */
export function parseJsonc(raw: string): unknown {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i] as string;

    if (inString) {
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }

    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    if (ch === "/" && raw[i + 1] === "/") {
      while (i < raw.length && raw[i] !== "\n") i++;
      out += "\n"; // keep the line break so the parser's error positions still line up
      continue;
    }
    if (ch === "/" && raw[i + 1] === "*") {
      i += 2;
      while (i < raw.length && !(raw[i] === "*" && raw[i + 1] === "/")) i++;
      i++; // land on the closing '/', the loop's own i++ steps past it
      continue;
    }
    // A closing brace/bracket retroactively makes the previous comma trailing. `out` only ever ends
    // with `,` here when that comma was structural: inside a string it would be followed by the
    // rest of the string and its closing quote.
    if (ch === "}" || ch === "]") out = out.replace(/,\s*$/, "");
    out += ch;
  }

  return JSON.parse(out);
}

export interface ComponentShape {
  properties: string[];
  required: string[];
}

/**
 * Every component's own `properties`/`required`, from `cms/faststore/components/cms_component__*.jsonc`,
 * keyed by `$componentKey`. Unlike `localComponentKeys` — a scan, for a one-line list of `$ref`
 * strings — this needs the full shape, so it parses; a malformed file is skipped rather than
 * failing the whole check, since `schemaDrift`'s key comparison already covers anything structural.
 */
export function localComponentSchemas(repoDir: string): Record<string, ComponentShape> {
  const dir = join(repoDir, "cms", "faststore", "components");
  if (!existsSync(dir)) return {};
  const out: Record<string, ComponentShape> = {};
  for (const file of readdirSync(dir)) {
    if (!file.endsWith(".jsonc")) continue;
    try {
      const parsed = parseJsonc(readFileSync(join(dir, file), "utf8")) as {
        $componentKey?: string;
        properties?: Record<string, unknown>;
        required?: string[];
      };
      if (!parsed.$componentKey) continue;
      out[parsed.$componentKey] = {
        properties: Object.keys(parsed.properties ?? {}),
        required: parsed.required ?? [],
      };
    } catch (err) {
      // Say it out loud. This used to swallow the error on the theory that a malformed file is not
      // this check's problem — but #399 proved the reader itself can reject a VALID file, and a
      // skipped component is a component `doctor` silently stops checking. Under-reporting is the
      // failure mode this whole module exists to prevent.
      console.warn(
        `  ! could not read ${file}: ${err instanceof Error ? err.message : err} — its properties are NOT being checked`
      );
    }
  }
  return out;
}

/** Same shape, read from what's published — `anyOf` items already carry the full component schema. */
export function publishedComponentSchemas(
  contentType: CmsContentType | undefined
): Record<string, ComponentShape> {
  const items = (contentType?.properties?.sections as Record<string, unknown> | undefined)?.items as
    | Record<string, unknown>
    | undefined;
  const anyOf = (items?.anyOf ?? []) as Record<string, unknown>[];
  const out: Record<string, ComponentShape> = {};
  for (const s of anyOf) {
    const key = String(s.$componentKey ?? "");
    if (!key) continue;
    out[key] = {
      properties: Object.keys((s.properties as Record<string, unknown> | undefined) ?? {}),
      required: (s.required as string[] | undefined) ?? [],
    };
  }
  return out;
}

export interface PropertyDrift {
  contentType: string;
  componentKey: string;
  /** In the repo, not on the account — invisible until the schema re-uploads, same as a whole missing section. */
  missingProps: string[];
  /** Required locally but optional (or absent) on the account — entries authored before the flip won't have it. */
  newlyRequiredProps: string[];
}

/**
 * One level down from `schemaDrift`: for a component key both sides already agree exists, do they
 * agree on shape? A component that gained a prop is `schemaDrift`-green — the key list didn't
 * change — right up until someone authors content with it and it renders nothing.
 */
export function propertyDrift(published: Record<string, CmsContentType>, repoDir: string): PropertyDrift[] {
  const local = localComponentSchemas(repoDir);
  const drift: PropertyDrift[] = [];
  for (const [contentType, schema] of Object.entries(published)) {
    const remote = publishedComponentSchemas(schema);
    for (const [componentKey, localShape] of Object.entries(local)) {
      const remoteShape = remote[componentKey];
      if (!remoteShape) continue; // not part of this content type, or missing entirely — schemaDrift's job
      const missingProps = localShape.properties.filter((p) => !remoteShape.properties.includes(p));
      const newlyRequiredProps = localShape.required.filter(
        (p) => remoteShape.properties.includes(p) && !remoteShape.required.includes(p)
      );
      if (missingProps.length > 0 || newlyRequiredProps.length > 0) {
        drift.push({ contentType, componentKey, missingProps, newlyRequiredProps });
      }
    }
  }
  return drift;
}

const SEMVER = /^(\d+)\.(\d+)\.(\d+)$/;

/**
 * Same rule `vtex content upload-schema` suggests: no published version yet → `1.0.0`; otherwise the
 * next **minor** bump on the highest published version. Ignores prerelease tags for the comparison
 * (`1.2.0-beta.1` sorts as `1.2.0`) — good enough for a suggestion the caller can always override
 * with `--version`.
 */
export function suggestNextSchemaVersion(versions: SchemaVersionRow[]): string {
  let best: { major: number; minor: number; patch: number } | null = null;
  for (const row of versions) {
    const parsed = typeof row.version === "string" ? SEMVER.exec(row.version.split("-")[0] ?? "") : null;
    const tuple = parsed
      ? { major: Number(parsed[1]), minor: Number(parsed[2]), patch: Number(parsed[3]) }
      : row.major !== undefined && row.minor !== undefined && row.patch !== undefined
        ? { major: row.major, minor: row.minor, patch: row.patch }
        : null;
    if (!tuple) continue;
    if (
      !best ||
      tuple.major > best.major ||
      (tuple.major === best.major && tuple.minor > best.minor) ||
      (tuple.major === best.major && tuple.minor === best.minor && tuple.patch > best.patch)
    ) {
      best = tuple;
    }
  }
  if (!best) return "1.0.0";
  return `${best.major}.${best.minor + 1}.0`;
}
