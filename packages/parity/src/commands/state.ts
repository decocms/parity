import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { emitEvent } from "../events.ts";
import { readEvents } from "../hub/data.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { STATE_GET_FILES, STATE_KEYS, STATE_KEY_NAMES, isRegisteredKey, misplacedHome } from "../migrate/state-layout.ts";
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
  /** Absent only for `merge` / `append`: the value is then an object of registered top-level keys. */
  key?: string;
  /** The value as JSON text. */
  json?: string;
  /** Read the JSON from this file; "-" is stdin (a value with quotes in it is easier to pipe). */
  file?: string;
  /** Shallow-merge objects into the existing value; scalars replace; lists are refused. */
  merge?: boolean;
  /** Add to a list (`queue`, `decisions`) without touching what is already in it. */
  append?: boolean;
  /** Create `.parity/` and an empty state when there is none (the first write of a new migration). */
  init?: boolean;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/**
 * `parity state set | merge | append`: the only way an agent writes migration.json. Agents had been
 * writing it with `jq … > tmp && mv`, or a `python3 -` that dumps the file, and neither goes through
 * the Write/Edit guard, so a `scopePages` or an `intake` copy came back the way it left. The writer
 * closes that path by construction rather than by detection: it accepts a registered key only,
 * refuses a pointer key (`intake`) that grows sub-keys, never rewrites `source.snapshot` (the cut a
 * migration was made from), writes through temp file + rename, and leaves one short
 * `state-set {key}` event per key.
 *
 * Three verbs, because "write the new entries" means different things per shape:
 *   set     replaces the whole value of ONE key (explicit: it is how you overwrite a list);
 *   merge   puts scalars, shallow-merges objects into the existing object, and REFUSES a list: a list
 *           given to a merge would replace the older entries, and `decisions` (the delegated ones are
 *           never removed) and `queue` are lists that only grow;
 *   append  adds items to a list and keeps every entry already there.
 * With no <key>, merge/append take an object of registered keys and apply all of them in ONE write:
 * the orchestrator's rule is one state write per dispatch cycle, and one call per key would turn that
 * into a runner turn per fact.
 *
 * The first write of a migration finds no migration.json: it is created (as `{}`) when `.parity/`
 * already exists, or with --init when it does not, instead of leaving the agent to improvise one
 * with the shell this command exists to replace.
 */
export function stateSetCommand(opts: StateSetOptions): number {
  const path = join(opts.dir, "migration.json");
  if (!existsSync(path) && !existsSync(opts.dir) && !opts.init)
    return fail(`parity state: no ${opts.dir} (pass --init for the first write of a new migration)`);
  if ((opts.json === undefined) === (opts.file === undefined))
    return fail("parity state: pass exactly one of --json '<value>' or --file <path|->");
  if (!opts.merge && !opts.append && !opts.key)
    return fail("parity state set: a <key> is required (use `merge` or `append` for several)");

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

  let state: Record<string, unknown> = {};
  if (existsSync(path)) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      if (!isObj(parsed)) throw new Error("not a JSON object");
      state = parsed;
    } catch (err) {
      return fail(`parity state: ${path} is not a valid state file (${(err as Error).message})`);
    }
  }

  // What to write: [key, value] pairs, each key checked against the registry.
  let patch: Array<[string, unknown]>;
  if (!opts.key) {
    if (!isObj(value)) return fail("parity state: without a <key> the value must be a JSON object of keys");
    patch = Object.entries(value);
  } else {
    patch = [[opts.key, value]];
  }
  if (patch.length === 0) return fail("parity state: nothing to write (empty object)");

  const written: string[] = [];
  for (const [key, v] of patch) {
    const reg = STATE_KEYS.find((k) => k.name === key);
    if (!isRegisteredKey(key)) {
      const home = misplacedHome(key);
      return fail(
        `parity state: "${key}" is not a registered migration.json key (src/migrate/state-layout.ts).${
          home ? ` That data lives in: ${home}.` : " There is no registered place for it: do not add a key."
        } Registered keys: ${STATE_KEY_NAMES.join(", ")}.`,
      );
    }
    // The run contract is the owner's, confirmed in the hub (#966 a): a dispatched agent runs with PARITY_AGENT
    // set, and this is the one form of the write the dispatch policy cannot read (`--file`).
    if (key === "autonomy" && process.env.PARITY_AGENT)
      return fail(
        `parity state: an agent (${process.env.PARITY_AGENT}) does not write the run contract (autonomy): the owner confirms it in the hub`,
      );
    const prev = state[key];
    let next: unknown = v;
    if (opts.append) {
      if (prev !== undefined && !Array.isArray(prev))
        return fail(`parity state append ${key}: the current value is not a list`);
      next = [...(Array.isArray(prev) ? prev : []), ...(Array.isArray(v) ? v : [v])];
    } else if (opts.merge) {
      // Any merge over a list, whatever the value (a list, an object, null, a scalar), would replace
      // the entries already there: `{"decisions":null}` erased a delegated decision.
      if (Array.isArray(prev))
        return fail(
          `parity state merge ${key}: the current value is a list; merge would replace it. Use \`parity state append ${key}\` to add, or \`parity state set ${key}\` to replace on purpose.`,
        );
      if (Array.isArray(v))
        return fail(
          `parity state merge ${key}: a list would replace the entries already there (decisions and queue only grow). Use \`parity state append ${key}\` to add, or \`parity state set ${key}\` to replace on purpose.`,
        );
      if (opts.key !== undefined && !isObj(v)) return fail(`parity state merge ${key}: the value must be a JSON object`);
      if (isObj(v) && isObj(prev)) next = { ...prev, ...v };
      else if (isObj(v) && Array.isArray(prev))
        return fail(`parity state merge ${key}: the current value is a list; use \`append\` or \`set\``);
    }
    // The run's dollar ceiling is the owner's too (`hub/run-ceiling.ts`): an agent that raised it would be spending
    // what nobody allowed. Checked on what would be written, so `set`, `merge` and a `--file` are the same write.
    if (
      key === "budget" &&
      process.env.PARITY_AGENT &&
      JSON.stringify(isObj(next) ? next.maxUsd : undefined) !==
        JSON.stringify(isObj(prev) ? prev.maxUsd : undefined)
    )
      return fail(
        `parity state: an agent (${process.env.PARITY_AGENT}) does not change the run's spending ceiling (budget.maxUsd): the owner answers its question or sets it`,
      );
    if (reg?.pointerOnly && isObj(next)) {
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

  mkdirSync(opts.dir, { recursive: true });
  writeStateAtomic(opts.dir, state);
  const verb = opts.append ? { append: true } : opts.merge ? { merge: true } : {};
  for (const key of written) emitEvent(opts.dir, "state-set", { key, ...verb });
  console.log(`state: ${opts.append ? "appended to" : "set"} ${written.join(", ")}`);
  return 0;
}
