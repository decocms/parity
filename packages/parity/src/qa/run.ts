import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { E2eCommandOptions } from "../commands/e2e.ts";
import { printReadiness } from "../commands/readiness.ts";
import type { RunOptions } from "../commands/run.ts";
import type { SweepCommandOptions } from "../commands/sweep.ts";
import { type Readiness, readiness, readinessExit } from "../hub/readiness.ts";
import { MILESTONE_ID, type QaContract, normalizePages, siteKey } from "./contract.ts";
import { loadMilestones } from "../commands/milestones.ts";
import { type StandaloneContext, standaloneContext } from "./mode.ts";
import { type BoardSyncRecord, readBoardSync } from "./board-cards.ts";
import { type ItemId, STORE_ONLY_ITEMS, type QaProfile } from "./profiles.ts";
import { type CapabilitiesOff, capabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { type QaSite, qaSite } from "./runs.ts";
import { listRuns } from "../storage/fs.ts";

/**
 * `parity qa run` — do the measuring a standalone QA needs, then judge it.
 *
 * It reads `qa.json`, runs what the profile says (`run` or `e2e`, then `sweep` when the profile has
 * one), writes `<dir>/readiness.json` and exits with `readinessExit` of the SAME reading
 * `parity readiness` gives: nothing in here decides pass or fail. The runners only leave reports on
 * disk; readiness reads them back through the contract (`qa/runs.ts`), so everything that rejects a
 * run there still holds: a run of another site, prod against itself, a run that compared too few
 * pages. A step that did not produce its report leaves its item `unknown`, which is never a pass.
 *
 * The three runners are injected: the real ones launch browsers, and the point of this file is what
 * it asks them for and what it does with the answer.
 */

export interface QaRunners {
  run: (opts: RunOptions) => Promise<number>;
  e2e: (opts: E2eCommandOptions) => Promise<number>;
  sweep: (opts: SweepCommandOptions) => Promise<number>;
  /**
   * Re-read the Studio board (`qa/board-cards.ts`). Called only when a board sync already exists:
   * readiness then reads `cards` from the board, and a sync older than the run this command just
   * wrote is `unknown` by rule, so without it `qa run` could never be ready again after the first
   * sync. Absent = the real reader (bounded, failure recorded).
   */
  board?: (dir: string, site: QaSite) => Promise<BoardSyncRecord>;
}

/** The real board re-read: the same one `parity qa cards sync` does, bounded by its own timeout. */
async function defaultBoardSync(dir: string, site: QaSite): Promise<BoardSyncRecord> {
  const [{ syncBoardCards }, { studioConfigFromEnv }] = await Promise.all([
    import("./board-cards.ts"),
    import("../board/studio.ts"),
  ]);
  return (await syncBoardCards(dir, site, { cfg: studioConfigFromEnv() })).record;
}

type QaStepName = "run" | "e2e" | "sweep" | "board-sync";

type QaStepPlan =
  | { name: "run"; opts: RunOptions }
  | { name: "e2e"; opts: E2eCommandOptions }
  | { name: "sweep"; opts: SweepCommandOptions }
  | { name: QaStepName; skipped: string };

interface QaStepResult {
  name: QaStepName;
  /** The runner's own exit code. Informative only: readiness, not this, decides the verdict. */
  code?: number;
  skipped?: string;
  /** The runner threw or never came back. The run's evidence for that step is whatever was on disk. */
  error?: string;
  seconds?: number;
}

/** The real runners. Loaded on use: they pull in the browser engine, which `--dry-run` and every error path must not pay for. */
export async function defaultQaRunners(): Promise<QaRunners> {
  const [{ runCommand }, { e2eCommand }, { sweepCommand }] = await Promise.all([
    import("../commands/run.ts"),
    import("../commands/e2e.ts"),
    import("../commands/sweep.ts"),
  ]);
  return { run: runCommand, e2e: e2eCommand, sweep: sweepCommand };
}

const READINESS_FILE = "readiness.json";
/**
 * Per step. The schedule payload's `activeDeadlineSeconds` is 90 min (commands/sweep.ts): a sweep is
 * never longer, and a `run` of a slow site is well under it.
 */
const DEFAULT_STEP_TIMEOUT_MIN = 90;

/**
 * `--scope`: site PATHS and nothing else. The value ends up in `--pages` of a real run, which also
 * understands `prod->cand` pairs, files and URLs; none of those is a scope, and a URL smuggled in
 * here would point a run at another host. So it is an allow-list of characters, not a blocklist:
 * a leading `/`, then path characters. No scheme, host, query, fragment, whitespace, `..` segment
 * or `->` pair. Pure, exported for the test.
 */
export function parseScope(raw: string | undefined): { paths?: string[]; error?: string } {
  if (raw === undefined) return {};
  const bad = (why: string) => ({ error: `--scope ${JSON.stringify(raw)}: ${why}` });
  if (raw.trim() === "") return bad("empty: pass site paths, e.g. /,/p/x");
  const entries = raw.split(",").map((p) => p.trim());
  for (const e of entries) {
    if (e === "") return bad("has an empty entry");
    if (!e.startsWith("/"))
      return bad(`"${e}" is not a path (start with /; a URL or a file is not a scope)`);
    if (e.startsWith("//")) return bad(`"${e}" starts with // (a host, not a path)`);
    if (!/^\/[A-Za-z0-9\-._~%+@:=/]*$/.test(e))
      return bad(`"${e}" has characters a path does not (no query, fragment, space, glob or ->)`);
    if (e.split("/").some((seg) => seg === ".." || seg === "."))
      return bad(`"${e}" has a . or .. segment`);
  }
  return { paths: normalizePages(entries) };
}

/** A milestone `--scope` resolved to: the pages a run can be pointed at, and what it names that they cannot cover. */
interface ScopeMilestone {
  id: string;
  /** Pages the milestone resolved to (the plan's, or qa.json's with no plan): what the run compares. Never empty (refused before). */
  pages: string[];
  /** The flows readiness judges for it, as in `parity readiness --milestone`. */
  flows: string[];
  /** Entries that resolved to no page (with no plan: a path qa.json does not list, every page kind): reported, never dropped. */
  missing: string[];
}

/**
 * `--scope` as typed: a milestone id (no leading `/`, no comma: what `MILESTONE_ID` allows) or a
 * list of site paths (`parseScope`). The milestones are the ones `parity milestones` lists for this
 * dir (qa.json's first), so `qa run --scope x` and `parity readiness --milestone x` mean the same
 * pages. Refused with a message, before any browser starts:
 * - an id no milestone has (a typo must not fall through to a full run, nor to a path);
 * - a milestone that resolves to NO page (of the plan, or of qa.json with no plan, where a kind
 *   never resolves): pointing `run` at nothing would make it discover pages on its own, and a run of
 *   pages the owner did not name would be read as this milestone's.
 * Pure but for the injected milestone list.
 */
function resolveScope(
  raw: string | undefined,
  load: () => { plan: boolean; milestones: Array<{ id: string; resolved: string[]; flows: string[]; missing: string[] }> },
): { paths?: string[]; milestone?: ScopeMilestone; error?: string } {
  if (raw === undefined || raw.trim().startsWith("/") || raw.includes(",") || !MILESTONE_ID.test(raw.trim())) return parseScope(raw);
  const id = raw.trim();
  const { plan, milestones: all } = load();
  const m = all.find((x) => x.id === id);
  if (!m)
    return {
      error: `--scope ${JSON.stringify(raw)}: not a path (start with /) and no milestone has that id${all.length ? ` (milestones: ${all.map((x) => x.id).join(", ")}; see parity milestones)` : ""}`,
    };
  if (!m.resolved.length)
    return {
      error: `--scope ${id}: the milestone resolves to no page ${plan ? "of the plan" : "of qa.json (no plan: a page kind cannot resolve, and a path must be in qa.json's pages)"} (unresolved: ${m.missing.join(", ") || "none"}). Nothing to run`,
    };
  return { paths: m.resolved, milestone: { id: m.id, pages: m.resolved, flows: m.flows, missing: m.missing } };
}

/** Does readiness judge `id` for this contract? (An excluded item needs no evidence run for it.) */
function applies(qa: QaContract, profile: QaProfile, id: ItemId): boolean {
  const rule = profile.readiness[id];
  if (typeof rule === "object" && "off" in rule) return false;
  if (qa.site?.kind === "content" && STORE_ONLY_ITEMS.includes(id)) return false;
  return true;
}

/**
 * The flows the profile's readiness needs captured, unless the profile names them (`cms-upgrade`).
 * Derived from the items that apply, so a content site is not asked for a cart it does not have and
 * a store always gets the purchase journey and login its readiness items read.
 */
export function flowsFor(qa: QaContract, profile: QaProfile): string[] {
  if (profile.run.flows) return [...profile.run.flows];
  const flows: string[] = [];
  if (applies(qa, profile, "purchase-journey")) flows.push("purchase-journey");
  if (applies(qa, profile, "login")) flows.push("login");
  return flows.length ? flows : ["homepage"];
}

/**
 * `parity e2e`'s own default list (commands/e2e.ts `DEFAULT_E2E_FLOWS`, kept equal by a test: that
 * module launches browsers and is not imported here), which leaves `login` out as opt-in.
 */
export const E2E_DEFAULT_FLOWS = [
  "homepage",
  "plp",
  "pdp",
  "purchase-journey",
  "search",
  "cart-interactions",
  "spa-navigation",
] as const;

/** e2e: the command's usual flows plus the `login` flow when readiness judges login; a content site gets the home. */
export function e2eFlowsFor(qa: QaContract, profile: QaProfile): string[] {
  if (profile.run.flows) return [...profile.run.flows];
  if (qa.site?.kind === "content") return ["homepage"];
  return [...E2E_DEFAULT_FLOWS, ...(applies(qa, profile, "login") ? ["login"] : [])];
}

export interface QaRunPlan {
  steps: QaStepPlan[];
  /** What the profile asks for that the command it maps to cannot express. Printed, never hidden. */
  notApplied: string[];
}

/**
 * What to run, as data. Pure: the only thing that reaches a runner is what is built here.
 * `scope` is already validated (`parseScope`).
 */
export function planQaRun(
  ctx: StandaloneContext,
  o: { output: string; scope?: string[]; sweep?: boolean; dir?: string; stepTimeoutMin?: number; off?: CapabilitiesOff },
): QaRunPlan {
  const { qa, profile } = ctx;
  const cand = qa.candUrl as string;
  const flows = flowsFor(qa, profile).join(",");
  const notApplied: string[] = [];
  const steps: QaStepPlan[] = [];
  const pages = o.scope ?? qa.pages;
  // Everything a runner would otherwise read from the CWD's `.parity/` (its plan, whose decisions
  // mark findings `accepted`; its routes.json; its recorded site profile) is this QA's dir instead:
  // `qa run --dir /tmp/qa-x` started inside another migration's repo must not judge this candidate
  // with that migration's plan and routes. A dir with no routes.json means no scope.
  const local = o.dir ? { routes: o.dir } : {};
  // Store versus content: every runner resolves it with `resolveSiteKind`, which reads this QA's
  // qa.json `site` first (the owner's answer) and never lets a re-detection of the home page beat
  // it: a headless store read as content would lose the e2e module. So the runners get the dir that
  // holds qa.json (`planDir` for run, `dir` for e2e and sweep), not a copy of the answer, and the
  // report records `qa.json` as the source. The sweep used to get neither and detected on its own.
  const kindDir = o.dir ? { dir: o.dir } : {};
  const off = o.off ?? {};
  // `run` and `e2e` drop these themselves (`derived`) and put the home, or a listing and a product
  // page, in their place; the plan says it, so `--dry-run` does too.
  for (const f of profile.run.base === "run" ? flows.split(",") : e2eFlowsFor(qa, profile)) {
    const owner = offOwner(off, "flows", f);
    if (owner) notApplied.push(`flow ${f}: capability ${owner.capability} is off (${owner.reason})`);
  }

  if (profile.run.base === "run") {
    if (profile.run.skipChecks?.length)
      notApplied.push(
        `profile ${profile.id} skips checks ${profile.run.skipChecks.join(", ")}: \`parity run\` skips whole modules only (--skip), so they still run`,
      );
    steps.push({
      name: "run",
      opts: {
        prod: qa.prodUrl as string,
        cand,
        flows,
        derived: true,
        viewports: "mobile,desktop",
        cep: "01310-100",
        runs: "1",
        output: o.output,
        failOn: "critical",
        open: false,
        // Never ask a question in a run nobody is watching (`qa run` is for cron and agents).
        interactive: false,
        ...(profile.run.only ? { only: profile.run.only.join(",") } : {}),
        ...(pages?.length ? { pages: pages.join(",") } : {}),
        ...(o.dir ? { planDir: o.dir } : {}),
        ...local,
        // The run's own watchdog (default 30 min) exits the whole process: give it the step's budget,
        // so a long `run` is not killed by its own cap long before `--step-timeout`.
        // 90% of it: the two firing together would let the step move on to the sweep and then have
        // the run's watchdog exit the process in the middle of it.
        timeout: Math.max(1, Math.floor((o.stepTimeoutMin ?? DEFAULT_STEP_TIMEOUT_MIN) * 0.9)),
        why: `parity qa run, profile ${profile.id}`,
      },
    });
  } else {
    if (o.scope)
      throw new Error(
        `--scope: profile ${profile.id} runs e2e, which tests one whole site and cannot be narrowed to pages`,
      );
    if (profile.run.only || profile.run.skipChecks?.length)
      notApplied.push(
        `profile ${profile.id} limits e2e to ${[...(profile.run.only ?? []), ...(profile.run.skipChecks ?? []).map((c) => `no ${c}`)].join(", ")}: \`parity e2e\` has no module selection, so every single-site check runs (a superset)`,
      );
    steps.push({
      name: "e2e",
      opts: {
        url: cand,
        flows: e2eFlowsFor(qa, profile).join(","),
        derived: true,
        viewports: "mobile,desktop",
        cep: "01310-100",
        output: o.output,
        failOn: "critical,high",
        open: false,
        ...local,
        ...kindDir,
      },
    });
  }

  if (!profile.sweep) steps.push({ name: "sweep", skipped: `profile ${profile.id} has no sweep` });
  else if (off["browser-sweep"])
    steps.push({ name: "sweep", skipped: `capability browser-sweep is off (${off["browser-sweep"].reason})` });
  else if (o.sweep === false) steps.push({ name: "sweep", skipped: "--no-sweep" });
  else if (o.scope)
    steps.push({
      name: "sweep",
      skipped: "--scope: a sweep crawls the whole site and cannot be narrowed to pages",
    });
  else
    steps.push({
      name: "sweep",
      opts: {
        url: cand,
        viewports: "desktop,mobile",
        output: o.output,
        failOn: "critical,high",
        ...local,
        ...kindDir,
        // Never files cards: no `board`, no `yes`. Filing is `parity sweep file`, a person's call.
      },
    });
  if (applies(qa, profile, "checkout") && !off["purchase-journey"] && !(typeof profile.readiness.checkout === "object" && "attest" in profile.readiness.checkout))
    notApplied.push(
      "checkout: the sweep runs the checkout flow only with `checkout.enabled` in .parityrc.json; without it the checkout item stays unknown (never a pass)",
    );
  if (profile.run.base === "run" && profile.run.only && !profile.run.flows)
    notApplied.push(
      `profile ${profile.id} limits modules (${profile.run.only.join(", ")}): the run captures only the flows readiness reads (${flows}), so checks that need other flows have less to judge`,
    );
  return { steps, notApplied };
}

const milestoneLine = (m: ScopeMilestone) =>
  `milestone ${m.id}: pages ${m.pages.join(", ")}; readiness judges flows ${m.flows.join(", ") || "none"}${m.missing.length ? `; unresolved, reported and never read as clean: ${m.missing.join(", ")}` : ""}. ${MILESTONE_NEVER_CLOSES}`;

/**
 * Said every time, because the exit code alone reads like a broken run: the score needs a run of
 * every qa.json page and the sweep is skipped, so those items read runs this command did not write
 * (or none), and the reading is never `ready`. That is the intended outcome, not a failure to fix.
 */
const MILESTONE_NEVER_CLOSES =
  "A milestone scope never closes go-live: the score and qa-sweep need a full run and a sweep, which a scoped run does not do, so it never exits 0 (2 is expected, 1 if something fails)";

export interface QaRunOptions {
  dir: string;
  /** Where the runners write and readiness reads. Default `<dir>/parity-output`. */
  output?: string;
  scope?: string;
  /** `--no-sweep`. */
  sweep?: boolean;
  /** Print the plan and stop: no runner, no file. */
  dryRun?: boolean;
  json?: boolean;
  /** Minutes before a step that never returns is given up on (each step, not the total). */
  stepTimeoutMin?: number;
  now?: Date;
}

const fail = (msg: string, json?: boolean): number => {
  if (json) console.log(JSON.stringify({ error: msg }));
  else console.error(`error: ${msg}`);
  return 2;
};

/**
 * Resolve after `ms` with a marker. NOT `unref`'d: a step left hanging with no live handle of its own
 * (an idle run whose browser is gone) would otherwise let the event loop drain, and the process
 * would end with exit 0 and no readiness.json, leaving the previous run's on disk. The timer keeps
 * it alive until the step returns or the deadline marks it abandoned.
 */
function deadline(ms: number): { promise: Promise<"timeout">; cancel: () => void } {
  let t: ReturnType<typeof setTimeout> | undefined;
  const promise = new Promise<"timeout">((r) => {
    t = setTimeout(() => r("timeout"), ms);
  });
  return { promise, cancel: () => clearTimeout(t) };
}

/**
 * The run ids in `output` that hold a readable report.json. Not `listRuns` alone: the real runners
 * create the run directory first and can fail after it (e2e "no capture completed", run's catch-all
 * when the browser will not start), leaving an empty directory that is not a measurement.
 */
function reportedRuns(output: string): Set<string> {
  const ids = new Set<string>();
  for (const x of listRuns(output)) {
    try {
      JSON.parse(readFileSync(x.reportPath, "utf8"));
      ids.add(x.id);
    } catch {
      /* no report, or a torn one: nothing measured there */
    }
  }
  return ids;
}

/** Write via a rename: a reader (the hub, an agent) never sees half of a readiness.json. */
function writeAtomic(path: string, data: string): void {
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, data, "utf8");
  renameSync(tmp, path);
}

export async function qaRunCommand(
  opts: QaRunOptions,
  runners: QaRunners | (() => Promise<QaRunners>),
): Promise<number> {
  const dir = resolve(opts.dir);
  const standalone = standaloneContext(dir);
  if (!standalone)
    return fail(
      existsSync(join(dir, "migration.json"))
        ? `${dir} holds a migration (migration.json): \`qa run\` is for standalone QA. Use \`parity run\` and \`parity readiness\` here.`
        : `no qa.json in ${dir}: start with \`parity qa init\``,
      opts.json,
    );
  if (standalone.state === "invalid")
    return fail(
      `${standalone.path} is invalid, nothing was run: ${standalone.errors.slice(0, 5).join("; ")} (parity qa show lists every error)`,
      opts.json,
    );
  const ctx = standalone.ctx;
  const { qa } = ctx;
  if (!qa.candUrl)
    return fail(
      "qa.json has no candUrl: a run must know which site is the candidate (parity qa init --cand <url> --force)",
      opts.json,
    );
  // The contract schema already refuses this; checked again because this is the command that would
  // spend an hour of browser time on a prod x prod "comparison" if a hand-built context slipped by.
  if (qa.prodUrl && siteKey(qa.prodUrl) === siteKey(qa.candUrl))
    return fail(
      `candUrl is the same site as prodUrl (${siteKey(qa.prodUrl)}): a candidate must be another host or port`,
      opts.json,
    );
  const output = resolve(opts.output ?? join(dir, "parity-output"));
  const scope = resolveScope(opts.scope, () => loadMilestones(dir, output));
  if (scope.error) return fail(scope.error, opts.json);
  // `--step-timeout abc`, 0 or a negative would fire every deadline at once: each step "abandoned"
  // the moment it starts, all of them running at the same time, nothing measured.
  if (opts.stepTimeoutMin !== undefined && !(Number.isFinite(opts.stepTimeoutMin) && opts.stepTimeoutMin > 0))
    return fail(`--step-timeout ${String(opts.stepTimeoutMin)}: minutes, a number above 0`, opts.json);

  let plan: QaRunPlan;
  try {
    plan = planQaRun(ctx, { output, scope: scope.paths, sweep: opts.sweep, dir, stepTimeoutMin: opts.stepTimeoutMin, off: capabilitiesOff(dir) });
  } catch (e) {
    return fail((e as Error).message, opts.json);
  }
  if (opts.dryRun) {
    if (opts.json) console.log(JSON.stringify({ dryRun: true, output, ...(scope.milestone ? { milestone: scope.milestone } : {}), ...plan }));
    else {
      console.log(
        `plan for profile ${ctx.profile.id} (nothing was run), runs written to ${output}:`,
      );
      if (scope.milestone) console.log(`  ${milestoneLine(scope.milestone)}`);
      for (const s of plan.steps)
        console.log(
          `  ${s.name.padEnd(6)} ${"skipped" in s ? `skipped: ${s.skipped}` : JSON.stringify(s.opts)}`,
        );
      for (const n of plan.notApplied) console.log(`  not applied: ${n}`);
    }
    return 0;
  }

  const r = typeof runners === "function" ? await runners() : runners;
  mkdirSync(output, { recursive: true });
  const startedAt = opts.now ?? new Date();
  // Until this command writes its verdict, readiness.json says a run is under way, never the last
  // run's `ready`: the runners' own watchdogs can end the process (`run` exits 130 at its cap, the
  // e2e/sweep watchdog SIGKILLs its pid, which is this one), and a reader must not find yesterday's
  // pass behind a run that died. The same goes for the exit code if the process ends on its own.
  writeAtomic(
    join(dir, READINESS_FILE),
    `${JSON.stringify(
      {
        ready: false,
        checkedAt: startedAt.toISOString(),
        items: [
          {
            id: "qa-run",
            label: "qa run terminou",
            status: "unknown",
            detail: `parity qa run começou em ${startedAt.toISOString()} e não escreveu o veredito: ainda rodando, ou interrompido (rode de novo)`,
          },
        ],
        qaRun: { startedAt: startedAt.toISOString(), output, state: "running" },
      },
      null,
      2,
    )}\n`,
  );
  const exitCodeBefore = process.exitCode;
  process.exitCode = 2;
  // Every report this command's steps wrote. A `pass` whose evidence is another run is older evidence.
  const startRuns = reportedRuns(output);
  const results: QaStepResult[] = [];
  if (!opts.json) for (const n of plan.notApplied) console.log(`not applied: ${n}`);
  if (scope.milestone && !opts.json) console.log(milestoneLine(scope.milestone));
  if (scope.paths && !opts.json)
    console.log(
      `scoped to ${scope.paths.join(", ")}: readiness only counts a run that compared every page in qa.json, so a narrower run informs but does not close the score`,
    );

  for (const step of plan.steps) {
    if ("skipped" in step) {
      results.push({ name: step.name, skipped: step.skipped });
      if (!opts.json) console.log(`skip ${step.name}: ${step.skipped}`);
      continue;
    }
    const t0 = Date.now();
    if (!opts.json)
      console.log(
        `\n▶ qa run: ${step.name} ${"url" in step.opts ? step.opts.url : step.opts.cand}`,
      );
    const before = reportedRuns(output);
    const cap = deadline((opts.stepTimeoutMin ?? DEFAULT_STEP_TIMEOUT_MIN) * 60_000);
    try {
      const work =
        step.name === "run"
          ? r.run(step.opts)
          : step.name === "e2e"
            ? r.e2e(step.opts)
            : r.sweep(step.opts);
      const code = await Promise.race([work, cap.promise]);
      if (code === "timeout") {
        // A step that wrote its report and then never returned (a sweep probe stuck on a frozen page
        // today; a `run` that went idle with its browser gone, seen on a local fixture) is what this
        // guards: the report is already on disk, and readiness judges that. The abandoned promise is
        // left behind: the process ends with this command. The step is an error, so the exit is
        // never 0 even when an older report would read as a pass.
        results.push({
          name: step.name,
          error: `did not return in ${opts.stepTimeoutMin ?? DEFAULT_STEP_TIMEOUT_MIN} min; abandoned, readiness reads what it left on disk`,
          seconds: Math.round((Date.now() - t0) / 1000),
        });
      } else if (![...reportedRuns(output)].some((id) => !before.has(id))) {
        // The real runners fail by RETURNING (pre-flight, bad config, "no capture completed": exit 2
        // and no report). Readiness would then read the last report on disk, a day-old pass, as
        // today's: the step is an error, so neither the exit nor readiness.json says ready.
        results.push({
          name: step.name,
          code,
          error: `returned ${code} and left no new report in ${output}: nothing was measured by this step; what readiness reads for it is older`,
          seconds: Math.round((Date.now() - t0) / 1000),
        });
        if (!opts.json) console.error(`${step.name}: ${results.at(-1)?.error}`);
      } else results.push({ name: step.name, code, seconds: Math.round((Date.now() - t0) / 1000) });
    } catch (e) {
      results.push({
        name: step.name,
        error: e instanceof Error ? e.message : String(e),
        seconds: Math.round((Date.now() - t0) / 1000),
      });
      if (!opts.json) console.error(`${step.name} failed: ${results.at(-1)?.error}`);
    } finally {
      cap.cancel();
    }
  }

  // A board sync on disk means readiness reads `cards` from the board, and the one on disk predates
  // the run just written: re-read it. A failed re-read is recorded by the sync (readiness then says
  // why `cards` is unknown) and is a step error here, so the exit is never 0 on it.
  if (readBoardSync(dir)) {
    const t0 = Date.now();
    if (!opts.json) console.log("\n▶ qa run: board-sync (Studio)");
    try {
      const rec = await (r.board ?? defaultBoardSync)(dir, qaSite(ctx.qa));
      results.push(
        rec.ok
          ? { name: "board-sync", seconds: Math.round((Date.now() - t0) / 1000) }
          : { name: "board-sync", error: `board not read: ${rec.error ?? "no reason recorded"}`, seconds: Math.round((Date.now() - t0) / 1000) },
      );
    } catch (e) {
      results.push({ name: "board-sync", error: e instanceof Error ? e.message : String(e), seconds: Math.round((Date.now() - t0) / 1000) });
    }
    if (!opts.json && results.at(-1)?.error) console.error(`board-sync: ${results.at(-1)?.error}`);
  }

  // The same reading `parity readiness --dir <dir> --output <output> [--milestone <id>]` gives, never
  // a second judge. A milestone scope is judged scoped, like `--milestone`: its pages, its flows, and
  // what it names that resolved to nothing, so `cards`/`coverage` cannot pass over an unread page.
  const m = scope.milestone;
  const reading: Readiness = readiness(dir, {
    output,
    now: opts.now,
    ...(m ? { pages: m.pages, flows: m.flows, unresolvedPages: m.missing } : {}),
  });
  const fresh = new Set([...reportedRuns(output)].filter((id) => !startRuns.has(id)));
  // A step can be fresh and still leave an item reading an older run: a run that did not compare
  // every qa.json page is skipped by `cards`/`score`, which then pick last week's. A `pass` that
  // points at a run this command did not write is not today's measurement.
  const stalePasses = reading.items
    .filter((i) => i.status === "pass" && i.link?.startsWith("run:") && !fresh.has(i.link.slice(4)))
    .map((i) => `${i.id} (run ${i.link?.slice(4)})`);
  const broken = [
    ...results.filter((x) => x.error).map((x) => x.name),
    ...(stalePasses.length ? [`itens lidos de runs anteriores: ${stalePasses.join(", ")}`] : []),
  ];
  const snapshot = {
    ...reading,
    // A step that measured nothing leaves older evidence in its items: the reading cannot be `ready`.
    ready: reading.ready && !broken.length,
    qaRun: {
      state: broken.length ? "incomplete" : "done",
      ...(broken.length ? { incomplete: `passo(s) sem medição nova: ${broken.join(", ")}` } : {}),
      startedAt: startedAt.toISOString(),
      finishedAt: new Date().toISOString(),
      output,
      ...(scope.paths ? { scope: scope.paths } : {}),
      // Additive: which milestone `--scope` named, and what of it no page covered.
      ...(m ? { milestone: m } : {}),
      steps: results,
    },
  };
  writeAtomic(join(dir, READINESS_FILE), `${JSON.stringify(snapshot, null, 2)}\n`);
  if (opts.json) console.log(JSON.stringify(snapshot));
  else {
    console.log("");
    printReadiness(reading);
    console.log(`\nreadiness.json written to ${join(dir, READINESS_FILE)}`);
  }
  const code = readinessExit(reading);
  process.exitCode = exitCodeBefore;
  // A step that threw, never came back, or returned without a new report leaves the evidence it
  // should have refreshed stale: an older pass must not become exit 0 on a day the run itself broke.
  return code === 0 && broken.length ? 2 : code;
}
