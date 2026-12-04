import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { MODULES, moduleOfCheck } from "../checks/modules.ts";
import { withdrawAccepted } from "../learned/lessons.ts";
import { ExpectedDivergence } from "../types/schema.ts";

/**
 * `parity accept` — records a user's as-is decision as a scoped `expectedDivergences` entry in
 * `.parityignore` (#481). This is the USER's call: an agent accepting findings on its own is how a
 * real gap disappears from the score, so the orchestrator prompts never run it unprompted.
 *
 * Edits the raw JSON instead of round-tripping through `ParityIgnore.parse`, which would write every
 * defaulted key back into a file the user wrote by hand.
 */
const FILE = ".parityignore";

function read(cwd: string): Record<string, unknown> {
  const path = join(cwd, FILE);
  return existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as Record<string, unknown>)
    : {};
}

function entries(raw: Record<string, unknown>): ExpectedDivergence[] {
  return Array.isArray(raw.expectedDivergences)
    ? (raw.expectedDivergences as ExpectedDivergence[])
    : [];
}

function write(cwd: string, raw: Record<string, unknown>): void {
  writeFileSync(join(cwd, FILE), `${JSON.stringify(raw, null, 2)}\n`);
}

function describe(e: ExpectedDivergence): string {
  const scope = [
    e.check && `check=${e.check}`,
    e.id && `id=${e.id}`,
    e.page && `page=${e.page}`,
    e.match && `match="${e.match}"`,
  ].filter(Boolean);
  return `${scope.join(" ")}  ${chalk.dim(`— ${e.note}`)}`;
}

export function acceptAdd(
  opts: { check?: string; id?: string; page?: string; match?: string; note?: string },
  cwd: string = process.cwd(),
): number {
  if (!opts.check && !opts.id) {
    console.error(chalk.red("✖ pass --check <check|module> or --id <issue-id>"));
    return 2;
  }
  // A typo here would be an acceptance that never matches; refuse it instead of recording it.
  if (opts.check && !Object.hasOwn(MODULES, opts.check) && !moduleOfCheck(opts.check)) {
    console.error(
      chalk.red(`✖ unknown check or module "${opts.check}" — see \`parity list modules\``),
    );
    return 2;
  }
  const parsed = ExpectedDivergence.safeParse({
    check: opts.check,
    id: opts.id,
    page: opts.page,
    match: opts.match,
    note: opts.note?.trim() || undefined,
  });
  if (!parsed.success) {
    console.error(
      chalk.red("✖ --note is required: an accepted finding with no reason is a forgotten gap"),
    );
    return 2;
  }
  const raw = read(cwd);
  raw.expectedDivergences = [...entries(raw), parsed.data];
  write(cwd, raw);
  console.log(chalk.green(`✔ accepted as-is: ${describe(parsed.data)}`));
  if (parsed.data.id) {
    const { retired } = withdrawAccepted(join(cwd, ".parity"), parsed.data.id);
    if (retired.length)
      console.log(
        chalk.yellow(
          `⚠ lesson(s) retired, their only evidence was this finding: ${retired.join(", ")}`,
        ),
      );
  }
  if (!parsed.data.id) {
    console.log(
      chalk.yellow(
        "⚠ broad rule (no --id): it will NOT cover critical findings — those stay in the score, top issues and --fail-on. Accept a critical one by its exact --id.",
      ),
    );
  }
  return 0;
}

export function acceptList(cwd: string = process.cwd()): number {
  const list = entries(read(cwd));
  if (list.length === 0) {
    console.log(chalk.dim("No accepted findings."));
    return 0;
  }
  list.forEach((e, i) => console.log(`  ${chalk.bold(i)}  ${describe(e)}`));
  return 0;
}

export function acceptRemove(index: number, cwd: string = process.cwd()): number {
  const raw = read(cwd);
  const list = entries(raw);
  if (!Number.isInteger(index) || index < 0 || index >= list.length) {
    console.error(chalk.red(`✖ no entry ${index} — see \`parity accept list\``));
    return 1;
  }
  const [removed] = list.splice(index, 1);
  raw.expectedDivergences = list;
  write(cwd, raw);
  console.log(chalk.green(`✔ removed: ${describe(removed!)}`));
  return 0;
}
