import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { emitEvent } from "../events.ts";
import { readEvents } from "../hub/data.ts";
import { STATE_GET_FILES, STATE_KEYS, STATE_KEY_NAMES, misplacedHome } from "../migrate/state-layout.ts";
import { parseSince } from "../timeline/compute.ts";

export interface StateGetOptions {
  dir: string;
  name: string;
  json?: boolean;
  /** events.jsonl only: keep these event types (comma-separated). */
  type?: string;
  /** events.jsonl only: ISO time or a duration back from now (90m, 6h, 2d). */
  since?: string;
  /** events.jsonl only: newest N after filtering. Default 50, at most 500. */
  limit?: number;
}

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;

const fail = (msg: string): number => {
  console.error(msg);
  return 2;
};

/**
 * `parity state get <name>`: the ONE reader for data that has no dedicated command. It returns a
 * single registered key of migration.json, or a registered file, never the whole state: the file is
 * ~200 KB on a real migration and an agent that reads it for one field spends tens of thousands of
 * tokens. An unregistered name fails with the place the datum belongs when there is one, so a
 * typo or a stale habit cannot quietly read (or hide) a copy.
 *
 * A registered key that is simply not set prints `null` and says so on stderr: absent is a fact
 * about the migration, not an error, but it must not look like a value somebody wrote.
 */
export function stateGetCommand(opts: StateGetOptions, now = Date.now()): number {
  const { dir, name } = opts;
  const isKey = STATE_KEY_NAMES.includes(name);
  const isFile = STATE_GET_FILES.includes(name);
  if (!isKey && !isFile) {
    const home = misplacedHome(name);
    return fail(
      `parity state get: "${name}" is not registered (src/migrate/state-layout.ts).${
        home ? ` That data lives in: ${home}.` : ""
      } Registered keys: ${STATE_KEY_NAMES.join(", ")}. Registered files: ${STATE_GET_FILES.join(", ")}.`,
    );
  }
  const filtering = opts.type !== undefined || opts.since !== undefined || opts.limit !== undefined;
  if (filtering && name !== "events.jsonl")
    return fail(`parity state get: --type/--since/--limit only apply to events.jsonl, not "${name}"`);

  const out = (v: unknown) => console.log(JSON.stringify(v, null, opts.json ? undefined : 2));

  if (name === "events.jsonl") {
    const path = join(dir, name);
    if (!existsSync(path)) return fail(`parity state get: no ${path} (nothing recorded yet)`);
    const since = opts.since === undefined ? undefined : parseSince(opts.since, now);
    if (since === null)
      return fail(`--since "${opts.since}" is neither an ISO time nor a duration like 90m, 6h, 2d`);
    if (opts.limit !== undefined && !(Number.isInteger(opts.limit) && opts.limit >= 1))
      return fail(`--limit must be a positive integer, got "${opts.limit}"`);
    const types = opts.type ? new Set(opts.type.split(",").map((t) => t.trim())) : null;
    const all = readEvents(dir);
    const matching = all.filter(
      (e) =>
        (!types || types.has(e.type)) &&
        (since === undefined || Date.parse(String((e as { ts?: string }).ts ?? "")) >= since),
    );
    const limit = Math.min(opts.limit ?? DEFAULT_LIMIT, MAX_LIMIT);
    const shown = matching.slice(-limit);
    // stderr, so stdout stays one JSON value: an empty answer must say it is empty.
    console.error(`events.jsonl: ${shown.length} of ${matching.length} matching (${all.length} recorded)`);
    out(shown);
    return 0;
  }

  if (isFile) {
    const path = join(dir, name);
    if (!existsSync(path)) return fail(`parity state get: no ${path}`);
    if (name.endsWith(".md")) {
      console.log(readFileSync(path, "utf8"));
      return 0;
    }
    try {
      out(JSON.parse(readFileSync(path, "utf8")));
      return 0;
    } catch (err) {
      return fail(`parity state get: ${path} is not valid JSON (${(err as Error).message})`);
    }
  }

  const path = join(dir, "migration.json");
  if (!existsSync(path)) return fail(`parity state get: no ${path}`);
  let state: Record<string, unknown>;
  try {
    state = JSON.parse(readFileSync(path, "utf8"));
  } catch (err) {
    return fail(`parity state get: ${path} is not valid JSON (${(err as Error).message})`);
  }
  if (!(name in state)) console.error(`${name} is not set in migration.json`);
  out(state[name] ?? null);
  return 0;
}

// ---- the one writer ---------------------------------------------------------------------------

export interface StateSetOptions {
  dir: string;
  /** Absent only for `merge`: the value is then an object of registered top-level keys. */
  key?: string;
  /** The value as JSON text. */
  json?: string;
  /** Read the JSON from this file; "-" is stdin (a value with quotes in it is easier to pipe). */
  file?: string;
  /** Shallow-merge an object into the existing value instead of replacing it. */
  merge?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `parity state set <key>` / `parity state merge [<key>]`: the only way an agent writes
 * migration.json. Agents had been writing it with `jq … > tmp && mv`, or a `python3 -` that dumps the
 * file, and neither goes through the Write/Edit guard, so a `scopePages` or an `intake` copy came
 * back the way it left. The writer closes that path by construction rather than by detection: it
 * accepts a registered key only, refuses a pointer key (`intake`, `golden`) that grows sub-keys, never
 * rewrites `source.snapshot` (the cut a migration was made from), writes through a temp file + rename
 * so a reader never sees half a file, and leaves one short `state-set {key}` event.
 *
 * `merge` with no key takes an object of registered keys and applies all of them in ONE write: the
 * orchestrator's rule is one state write per dispatch cycle, and one call per key would turn that
 * into a runner turn per fact.
 */
export function stateSetCommand(opts: StateSetOptions): number {
  const path = join(opts.dir, "migration.json");
  if (!existsSync(path)) return fail(`parity state: no ${path}`);
  if ((opts.json === undefined) === (opts.file === undefined))
    return fail("parity state: pass exactly one of --json '<value>' or --file <path|->");
  if (!opts.merge && !opts.key) return fail("parity state set: a <key> is required (use `merge` for several)");

  let raw: string;
  try {
    raw = opts.json ?? readFileSync(opts.file === "-" ? 0 : (opts.file as string), "utf8");
  } catch (err) {
    return fail(`parity state: cannot read ${opts.file}: ${(err as Error).message}`);
  }
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch (err) {
    return fail(`parity state: the value is not valid JSON (${(err as Error).message})`);
  }

  let state: Record<string, unknown>;
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8"));
    if (!isObj(parsed)) throw new Error("not a JSON object");
    state = parsed;
  } catch (err) {
    return fail(`parity state: ${path} is not a valid state file (${(err as Error).message})`);
  }

  // What to write: [key, value] pairs, each key checked against the registry.
  let patch: Array<[string, unknown]>;
  if (!opts.key) {
    if (!isObj(value)) return fail("parity state merge: without a <key> the value must be a JSON object of keys");
    patch = Object.entries(value);
  } else {
    patch = [[opts.key, value]];
  }
  if (patch.length === 0) return fail("parity state: nothing to write (empty object)");

  const written: string[] = [];
  for (const [key, v] of patch) {
    const reg = STATE_KEYS.find((k) => k.name === key);
    if (!reg) {
      const home = misplacedHome(key);
      return fail(
        `parity state: "${key}" is not a registered migration.json key (src/migrate/state-layout.ts).${
          home ? ` That data lives in: ${home}.` : " There is no registered place for it: do not add a key."
        } Registered keys: ${STATE_KEY_NAMES.join(", ")}.`,
      );
    }
    // `merge <key>` and top-level `merge` of an object value both fold into the existing object.
    const mergeInto = opts.merge && opts.key !== undefined;
    if (mergeInto && !isObj(v)) return fail(`parity state merge ${key}: the value must be a JSON object`);
    const prev = state[key];
    const next = mergeInto ? { ...(isObj(prev) ? prev : {}), ...(v as Record<string, unknown>) } : v;
    if (reg.pointerOnly && isObj(next)) {
      const had = isObj(prev) ? Object.keys(prev) : [];
      const extra = Object.keys(next).filter((s) => !reg.pointerOnly?.includes(s) && !had.includes(s));
      if (extra.length)
        return fail(
          `parity state: "${key}" is a pointer {${reg.pointerOnly.join(", ")}} and must not carry ${extra.join(", ")}: that is a copy of ${reg.noDuplicate ?? "another file"}.`,
        );
    }
    // Written once, by discovery: the only way `source-drift` can tell what the migration already has.
    if (key === "source" && isObj(prev) && prev.snapshot !== undefined) {
      const snap = isObj(next) ? next.snapshot : undefined;
      if (JSON.stringify(snap) !== JSON.stringify(prev.snapshot))
        return fail(
          "parity state: source.snapshot is written once and never overwritten (a reconcile advances source.reconciledTo)",
        );
    }
    state[key] = next;
    written.push(key);
  }

  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
  for (const key of written) emitEvent(opts.dir, "state-set", { key, ...(opts.merge ? { merge: true } : {}) });
  console.log(`state: set ${written.join(", ")}`);
  return 0;
}
