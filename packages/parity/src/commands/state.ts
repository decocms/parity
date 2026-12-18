import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../hub/data.ts";
import { STATE_GET_FILES, STATE_KEY_NAMES, misplacedHome } from "../migrate/state-layout.ts";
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
