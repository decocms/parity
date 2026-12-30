import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { parseIntake } from "../intake/schema.ts";
import { resolveMilestone } from "../migrate/milestones.ts";
import { MILESTONE_FLOWS, MILESTONE_ID, QA_FILE, type QaContract, parseQaContract, readQaContract } from "./contract.ts";
import { parseTarget } from "./init.ts";

/**
 * `parity qa milestone <id>` — add, change or remove one milestone in `qa.json`.
 *
 * Its own verb rather than more `qa init` flags: `init --force` rewrites the whole contract and
 * drops its attestations, and a person who only wants to name what ships first must not pay that.
 * It edits only `milestones`, and only through the strict schema: what it writes is what every
 * reader parses.
 *
 * It does not refuse a page qa.json does not list, or a page kind: the owner may add the page to
 * the contract later, and a kind (`home`, `pdp`) is a fair thing to name. Both are said out loud
 * here and reported as `missing` by every reader (`parity milestones`, readiness, `qa run --scope`),
 * never dropped.
 */
export interface QaMilestoneOptions {
  dir: string;
  id: string;
  name?: string;
  /** Comma-separated paths or kinds. Required to create; replaces the list when given. */
  pages?: string;
  /** Comma-separated flow names; "" clears. Replaces the list when given. */
  flows?: string;
  target?: string | number;
  remove?: boolean;
  json?: boolean;
}

const fail = (msg: string, json?: boolean): number => {
  if (json) console.log(JSON.stringify({ ok: false, error: msg }));
  else console.error(chalk.red(msg));
  return 2;
};

const list = (v: string): string[] =>
  v
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

type QaMilestone = NonNullable<QaContract["milestones"]>[number];

/** The ids of intake.json's `scope.milestones` in this dir, if any (unreadable: none). */
function intakeMilestones(dir: string): string[] {
  try {
    const f = join(dir, "intake.json");
    if (!existsSync(f)) return [];
    return (parseIntake(JSON.parse(readFileSync(f, "utf8"))).intake?.scope?.milestones ?? []).map((m) => m.id);
  } catch {
    return [];
  }
}

/** What a milestone names that qa.json's pages cannot resolve: paths it does not list, and every kind. */
function unresolvedEntries(qa: Pick<QaContract, "pages">, m: QaMilestone): { paths: string[]; kinds: string[] } {
  const r = resolveMilestone({ pages: (qa.pages ?? []).map((path) => ({ path, kind: "unknown" })) }, m);
  return { paths: r.missing.filter((e) => e.startsWith("/")), kinds: r.missing.filter((e) => !e.startsWith("/")) };
}

export function qaMilestoneCommand(opts: QaMilestoneOptions): number {
  const dir = resolve(opts.dir);
  if (existsSync(join(dir, "migration.json")))
    return fail(
      `${dir} holds a migration (migration.json): its milestones are the intake's and the run's (parity milestones), not qa.json's`,
      opts.json,
    );
  const read = readQaContract(dir);
  if (read.state === "absent") return fail(`no ${QA_FILE} in ${dir}: run \`parity qa init\` first`, opts.json);
  if (read.state === "invalid") return fail(`${read.path} is invalid, nothing changed:\n${read.errors.join("\n")}`, opts.json);
  if (!MILESTONE_ID.test(opts.id))
    return fail(`milestone id ${JSON.stringify(opts.id)}: letters, digits, '.', '_' or '-', not starting with '/' (it is what --scope takes)`, opts.json);

  const current = read.contract.milestones ?? [];
  const existing = current.find((m) => m.id === opts.id);
  let next: QaMilestone[];
  if (opts.remove) {
    if (opts.name !== undefined || opts.pages !== undefined || opts.flows !== undefined || opts.target !== undefined)
      return fail("--remove takes no other option", opts.json);
    if (!existing) return fail(`no milestone ${opts.id} in ${read.path}${current.length ? ` (there are: ${current.map((m) => m.id).join(", ")})` : ""}`, opts.json);
    next = current.filter((m) => m.id !== opts.id);
  } else {
    const t = parseTarget(opts.target);
    if (t.error) return fail(t.error, opts.json);
    const flows = opts.flows === undefined ? (existing?.flows ?? []) : list(opts.flows);
    // Refused here with the list, not only by the schema: a flow nothing judges would leave the
    // milestone without it in silence (no item, not even an excluded one).
    const unjudged = flows.filter((f) => !(MILESTONE_FLOWS as readonly string[]).includes(f));
    if (unjudged.length)
      return fail(`--flows: readiness judges no flow named ${unjudged.join(", ")} (it judges ${MILESTONE_FLOWS.join(", ")}); nothing would judge it, so the milestone would read without it`, opts.json);
    const pages = opts.pages === undefined ? existing?.pages : list(opts.pages);
    if (!pages?.length)
      return fail(`--pages is required${existing ? " to be non-empty" : " to create a milestone"}: paths (/cart) or page kinds (home, pdp), comma-separated`, opts.json);
    const m: QaMilestone = {
      id: opts.id,
      name: opts.name?.trim() || existing?.name || opts.id,
      pages,
      flows: flows as QaMilestone["flows"],
      ...(t.target !== undefined ? { target: t.target } : existing?.target !== undefined ? { target: existing.target } : {}),
    };
    next = existing ? current.map((x) => (x.id === opts.id ? m : x)) : [...current, m];
  }

  // The last milestone removed drops the field: an empty list would be "no milestone" spelled as one.
  const { milestones: _drop, ...rest } = read.contract;
  const parsed = parseQaContract(next.length ? { ...rest, milestones: next } : rest);
  if (!parsed.contract) return fail(`qa.json would be invalid, nothing changed:\n${parsed.errors.join("\n")}`, opts.json);
  writeFileSync(read.path, `${JSON.stringify(parsed.contract, null, 2)}\n`);

  const saved = parsed.contract.milestones?.find((m) => m.id === opts.id);
  const gaps = saved ? unresolvedEntries(parsed.contract, saved) : { paths: [], kinds: [] };
  // qa.json's milestones come before intake.json's (`loadMilestones`): the first one written hides
  // every intake milestone, and the last one removed brings them back. Either switch is said.
  const intake = intakeMilestones(dir);
  const switched = intake.length && (current.length === 0) !== (next.length === 0) ? (next.length ? "shadows" : "restores") : null;
  const switchText = switched === "shadows"
    ? `qa.json now has milestones, so intake.json's (${intake.join(", ")}) are no longer read by parity milestones, readiness --milestone or qa run --scope`
    : switched === "restores"
      ? `qa.json has no milestone left: intake.json's (${intake.join(", ")}) are read again`
      : null;
  if (opts.json) {
    console.log(JSON.stringify({ ok: true, file: read.path, ...(opts.remove ? { removed: opts.id } : { milestone: saved, unresolved: gaps }), ...(switched ? { intake: { [switched]: intake } } : {}) }));
    return 0;
  }
  if (switchText) console.log(chalk.yellow(switchText));
  if (opts.remove) {
    console.log(chalk.green(`removed milestone ${opts.id}`) + chalk.dim(` from ${read.path}`));
    return 0;
  }
  console.log(
    chalk.green(`${existing ? "updated" : "added"} milestone ${opts.id}`) +
      chalk.dim(` in ${read.path}: pages ${saved?.pages.join(", ")}; flows ${saved?.flows.join(", ") || "none (readiness judges no flow for it)"}${saved?.target !== undefined ? `; target ${saved.target}` : ""}`),
  );
  if (gaps.paths.length)
    console.log(chalk.yellow(`not in qa.json pages, reported as missing until qa.json lists them: ${gaps.paths.join(", ")}`));
  if (gaps.kinds.length)
    console.log(chalk.yellow(`page kinds need a plan to resolve; without one they are reported as missing, never dropped: ${gaps.kinds.join(", ")}`));
  return 0;
}
