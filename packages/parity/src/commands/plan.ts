import { queueOf } from "../hub/queue-overlay.ts";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, extname, join, relative, resolve } from "node:path";
/**
 * `parity plan set-status <name> <status>` — the orchestrator's API for
 * marking a component's porting progress in `migration-plan.json`, instead of
 * hand-editing the JSON. A thin wrapper over {@link loadPlan}/{@link savePlan}.
 * Defaults to `.parity/` in the target repo so the plan lives with the
 * `.parity/migration.json` state file and survives a resume.
 */

import chalk from "chalk";
import {
  STUDIO_LOGIN_HINT,
  fetchClientNotes,
  postParityComment,
  studioConfigFromEnv,
  syncBoardToStudio,
} from "../board/studio.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { emitEvent, emitStatusChange } from "../events.ts";
import { withdrawVerification } from "../learned/lessons.ts";
import { decidePageKind } from "../migrate/routes.ts";
import { discoverRuns } from "../storage/fs.ts";
import {
  type Board,
  type ComponentStatus,
  type Disposition,
  type PageColumn,
  type PageStatus,
  type ScopeConflict,
  addPlanComponent,
  addPlanPage,
  claimRow,
  heartbeat,
  key,
  loadPlan,
  mergePlanDecisions,
  mergeScopedBoards,
  pagePlan,
  planBoard,
  planProgress,
  provenanceCounts,
  recordTouch,
  releaseRow,
  savePlan,
  setComponentProvenance,
  setComponentReference,
  setComponentStatus,
  setComponentVerified,
  setPageBoardItemId,
  setPageStatus,
  totalTouches,
} from "../migrate/plan.ts";
import {
  type EvidenceInputs,
  type ReconcileState,
  proposeEvidenceMoves,
  proposePlanMoves,
} from "../migrate/reconcile-plan.ts";
import { thinPage } from "../migrate/plan-judge.ts";
import { redoPlan } from "../migrate/plan-redo.ts";

const STATUSES: ComponentStatus[] = [
  "pending",
  "partial",
  "done",
  "as-is",
  "upgrade",
  "skipped",
  "vanished",
];
const PAGE_STATUSES: PageStatus[] = ["pending", "code", "done", "skipped"];

export function planSetStatusCommand(
  dir: string,
  name: string,
  status: string,
  opts: { create?: "global" | "page"; note?: string } = {},
): number {
  if (!STATUSES.includes(status as ComponentStatus)) {
    console.error(chalk.red(`Invalid status "${status}". Use one of: ${STATUSES.join(", ")}`));
    return 1;
  }
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const existed = plan.components.length;
  const before = new Map(plan.components.map((c) => [c, c.status]));
  let component: ReturnType<typeof setComponentStatus>;
  try {
    component = setComponentStatus(plan, name, status as ComponentStatus, {
      ...(opts.create ? { create: { scope: opts.create } } : {}),
      note: opts.note,
      source: "orchestrator",
    });
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    return 1;
  }
  if (!component) {
    console.error(chalk.red(`No component matching "${name}" in the plan`));
    console.error(
      chalk.yellow(
        "A capture can miss a component that exists — a zero-height overlay header, a portal-rendered panel. Add it with --create global|page if this is one of those, so the plan can hold a decision about it.",
      ),
    );
    return 1;
  }
  if (plan.components.length > existed) {
    console.log(
      chalk.yellow(
        `  + created ${component.name} (${opts.create}, origin: manual) — not from the capture`,
      ),
    );
  }
  savePlan(dir, plan);
  emitStatusChange(dir, {
    kind: "component",
    name: component.name,
    from: before.get(component) ?? null,
    to: status,
  });
  console.log(`${chalk.green("✓")} ${component.name} → ${status}`);
  // `done` is a decision; the hub's bars read the measured verdict. Without one the row counts as
  // "unmeasured" forever, whatever numbers the note quotes — say so at the moment it is set.
  if (status === "done" && component.verified?.verdict !== "pass") {
    const v = component.verified?.verdict;
    console.log(
      chalk.yellow(
        `  ${v ? `last measured verdict is "${v}"` : "no measured verdict"} — the hub counts it as unmeasured until one is recorded: \`parity plan audit --cand <url> --only "${component.name}"\` (or \`parity plan verify "${component.name}" pass|fail --note "<what you saw>"\`)`,
      ),
    );
  }
  // An accepted divergence with no recorded reason is indistinguishable from a forgotten gap.
  if ((status === "upgrade" || status === "as-is") && !component.reference) {
    console.log(
      chalk.yellow(
        `  no reason recorded — run \`parity plan set-reference ${component.name} --note "<why>"${
          status === "upgrade" ? " --url <reference site>" : ""
        }\``,
      ),
    );
  }
  return 0;
}

export function planSetPageStatusCommand(
  dir: string,
  path: string,
  status: string,
  opts: { token?: string } = {},
): number {
  if (!PAGE_STATUSES.includes(status as PageStatus)) {
    console.error(chalk.red(`Invalid status "${status}". Use one of: ${PAGE_STATUSES.join(", ")}`));
    return 1;
  }
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  // A worker writes under its lease: a write whose token no longer holds the row is the stale
  // worker overwriting whoever took it over, so it is refused, not applied.
  if (opts.token && heartbeat(plan, path, opts.token, Date.now()) === "claim-lost") {
    console.error(chalk.red(`claim-lost: ${path} is no longer held under this token`));
    return 2;
  }
  const before = new Map(plan.pages.map((p) => [p, p.status]));
  const page = setPageStatus(plan, path, status as PageStatus);
  if (!page) {
    console.error(chalk.red(`No page matching "${path}" in the plan`));
    return 1;
  }
  savePlan(dir, plan);
  emitStatusChange(dir, {
    kind: "page",
    name: page.path,
    from: before.get(page) ?? null,
    to: status,
  });
  console.log(`${chalk.green("✓")} ${page.path} → ${status}`);
  return 0;
}

/**
 * `parity plan claim|heartbeat|release` — the lease a worker holds on a page while it works it,
 * so N workers on one plan never build the same page. Exit 2 = `held` / `claim-lost` (expected
 * contention, not an error); the token is the only stdout line on a successful claim, so a worker
 * can `TOKEN=$(parity plan claim ...)`.
 */
export function planClaimCommand(dir: string, path: string | undefined, by: string): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const r = claimRow(plan, path, by, Date.now());
  if (r === null) {
    console.error(path ? chalk.red(`No page matching "${path}" in the plan`) : "nothing to claim");
    return path ? 1 : 2;
  }
  if (r === "held") {
    console.error(chalk.yellow(`held: ${path} has a live claim`));
    return 2;
  }
  savePlan(dir, plan);
  emitEvent(dir, "claim", { page: r.page.path, by });
  console.error(`${chalk.green("✓")} claimed ${r.page.path}`);
  console.log(r.token);
  return 0;
}

export function planLeaseCommand(
  dir: string,
  action: "heartbeat" | "release",
  path: string,
  token: string,
): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const r =
    action === "heartbeat"
      ? heartbeat(plan, path, token, Date.now())
      : releaseRow(plan, path, token);
  if (r === null) {
    console.error(chalk.red(`No page matching "${path}" in the plan`));
    return 1;
  }
  if (r === "claim-lost") {
    console.error(chalk.red(`claim-lost: ${path} is no longer held under this token`));
    emitEvent(dir, "claim-lost", { page: path });
    return 2;
  }
  savePlan(dir, plan);
  // A heartbeat every 15 s per worker would drown the activity feed; only the release is news.
  if (action === "release") emitEvent(dir, "claim-released", { page: path });
  console.log(`${chalk.green("✓")} ${action} ${path}`);
  return 0;
}

/**
 * `parity plan add-page <path>` — put a page the capture missed into the plan. Without it the only
 * way to extend a plan was a re-capture, which can miss the same pages again. The kind is decided
 * the way capture decides it (URL shape, demoted to `other` on a content site) unless `--kind` says
 * otherwise; an explicit kind is a decision and is recorded as one.
 */
export function planAddPageCommand(dir: string, rawPath: string, opts: { kind?: string }): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  let path: string;
  try {
    // A full URL is accepted, but only for this site: a page from another origin is not a page of
    // this plan.
    // A plan built from a design (`parity design plan`) has no site: `url` is "". There is no
    // origin to check a full URL against, and a bare path is still a page of this plan. Without
    // the fallback base `new URL("/x", "")` throws and EVERY path read as invalid.
    const u = new URL(rawPath, plan.url || "http://no-site.invalid");
    if (plan.url && /^[a-z][a-z0-9+.-]*:/i.test(rawPath) && u.origin !== new URL(plan.url).origin) {
      console.error(chalk.red(`${rawPath} is not on ${new URL(plan.url).origin}`));
      return 1;
    }
    if (!plan.url && /^[a-z][a-z0-9+.-]*:/i.test(rawPath)) {
      console.error(chalk.red(`this plan has no site URL (built from a design): pass a path like /about, not ${rawPath}`));
      return 1;
    }
    path = u.pathname.replace(/\/+$/, "") || "/";
  } catch {
    console.error(chalk.red(`Invalid page path "${rawPath}"`));
    return 1;
  }
  const kind = opts.kind?.trim();
  if (opts.kind !== undefined && !kind) {
    console.error(chalk.red("--kind is empty"));
    return 2;
  }
  const decided = kind
    ? { kind, evidence: `kind set with plan add-page --kind ${kind}` }
    : decidePageKind(
        path,
        plan.discovery?.siteProfile ?? "commerce",
        plan.discovery?.profileEvidence ?? "plan has no recorded site profile",
      );
  const { page, added } = addPlanPage(plan, {
    path,
    kind: decided.kind,
    kindEvidence: `added by plan add-page; ${decided.evidence}`,
  });
  if (!added) {
    console.log(`${chalk.yellow("=")} ${page.path} is already in the plan (${page.kind}, ${page.status ?? "pending"}) — left as is`);
    return 0;
  }
  savePlan(dir, plan);
  emitStatusChange(dir, { kind: "page", name: page.path, from: null, to: "pending" });
  console.log(`${chalk.green("+")} ${page.path} added as ${page.kind} (pending; no components recorded — capture it to fill them)`);
  return 0;
}

const DISPOSITION_STYLE: Record<Disposition, (s: string) => string> = {
  build: chalk.red,
  validate: chalk.yellow,
  upgrade: chalk.cyan,
  "as-is": chalk.gray,
  settled: chalk.green,
};

/**
 * `parity plan set-reference` — point a component's comparison at something other than prod, or
 * just record why it diverges. This is what keeps an intentional improvement from being reported
 * as a defect forever: `parity section --prod <url>` accepts any URL, so the reference site
 * becomes the thing the component is checked against.
 */
export function planSetReferenceCommand(
  dir: string,
  name: string,
  opts: { url?: string; selector?: string; note: string; designNode?: string },
): number {
  // `<file>#<nodeId>`; node ids contain `:` but never `#`, so the last `#` splits them.
  let designNode: { file: string; nodeId: string } | undefined;
  if (opts.designNode !== undefined) {
    const i = opts.designNode.lastIndexOf("#");
    if (i < 1 || i === opts.designNode.length - 1) {
      console.error(chalk.red(`--design-node must be <file.fig>#<nodeId>, got "${opts.designNode}"`));
      return 1;
    }
    // A plan from a design has `selector: null` on every row: without one here the audit can never
    // find the candidate's element, and the row stays inconclusive forever.
    if (!opts.selector) {
      console.error(chalk.red("--design-node needs --selector <css>: the candidate element the node is judged against"));
      return 1;
    }
    const abs = resolve(opts.designNode.slice(0, i));
    if (!existsSync(abs)) {
      console.error(chalk.red(`No design file at ${abs}`));
      return 1;
    }
    // Stored relative to the plan's dir (`design/source.fig`), never this machine's absolute path:
    // the plan is committed and read on other checkouts. `plan audit` resolves it against --dir.
    designNode = { file: relative(resolve(dir), abs), nodeId: opts.designNode.slice(i + 1) };
  }
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const component = setComponentReference(plan, name, {
    // A design node is the reference: no site to point at unless one was asked for, and a url here
    // would make the prod comparison run against it as well.
    url: opts.url ?? (designNode ? "" : plan.url),
    selector: opts.selector ?? null,
    note: opts.note,
    ...(designNode ? { designNode } : {}),
  });
  if (!component) {
    console.error(
      chalk.red(`No component matching "${name}" in the plan — add it to a page first: parity plan add-component ${name} --page <path>`),
    );
    return 1;
  }
  savePlan(dir, plan);
  console.log(
    `${chalk.green("✓")} ${component.name} → reference ${designNode ? `${designNode.file}#${designNode.nodeId}` : component.reference?.url}`,
  );
  return 0;
}

/**
 * `parity plan add-component` — put a component the plan does not have on a page. A plan built
 * from a design lists the file's COMPONENT definitions (header, button, icon); the sections of a
 * page drawn as loose layers are in no list, so there was no row to hang a design reference or a
 * status on, and `set-reference` answered "No component matching". Merge: an existing row is left
 * as it is and only gains the page edge.
 */
export function planAddComponentCommand(
  dir: string,
  name: string,
  opts: { page: string; designNode?: string; selector?: string; note?: string },
): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  if (!name.trim()) {
    console.error(chalk.red("component name is empty"));
    return 2;
  }
  const { component, added, page } = addPlanComponent(plan, { name: name.trim(), page: opts.page });
  if (!page) {
    console.error(chalk.red(`No page "${opts.page}" in the plan — add it first: parity plan add-page ${opts.page}`));
    return 1;
  }
  savePlan(dir, plan);
  console.log(`${chalk.green("✓")} ${component.name} ${added ? "added" : "already in the plan"} on ${page.path}`);
  if (opts.designNode === undefined) return 0;
  return planSetReferenceCommand(dir, component.name, {
    designNode: opts.designNode,
    selector: opts.selector,
    note: opts.note ?? "from the design",
  });
}

/**
 * `parity plan verify` — record that a component was actually compared, and against what. A
 * `done` row with no verification only means the code exists.
 */
export function planVerifyCommand(
  dir: string,
  name: string,
  verdict: string,
  opts: { note?: string; at?: string; page?: string },
): number {
  // `inconclusive` is not a milder `fail`. It says the instrument could not
  // read this, which is what a reader needs in order to go fix the instrument
  // instead of dispatching a fixer at a defect nobody has demonstrated.
  if (verdict !== "pass" && verdict !== "fail" && verdict !== "inconclusive") {
    console.error(chalk.red(`Invalid verdict "${verdict}". Use pass, fail or inconclusive.`));
    return 1;
  }
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const component = setComponentVerified(
    plan,
    name,
    verdict,
    opts.at ?? new Date().toISOString(),
    opts.note,
    opts.page ? { page: opts.page } : undefined,
  );
  if (!component) {
    console.error(chalk.red(`No component matching "${name}" in the plan`));
    return 1;
  }
  savePlan(dir, plan);
  if (verdict === "fail") withdrawVerification(dir, component.name, component.verified?.at ?? "");
  const mark =
    verdict === "pass"
      ? chalk.green("✓")
      : verdict === "inconclusive"
        ? chalk.yellow("?")
        : chalk.red("✗");
  console.log(`${mark} ${component.name} → ${verdict} (against ${component.verified?.against})`);
  return 0;
}

/**
 * `parity plan merge <source>` — bring a freshly captured plan into the canonical one without
 * losing what was decided. The orchestrator copies the plan from the migrate output dir into the
 * target repo; a plain copy would revert every ported/accepted/upgraded/verified row, and since
 * the canonical plan is committed, that revert lands as a diff nobody wrote.
 */
export function planMergeCommand(dir: string, sourceDir: string): number {
  const fresh = loadPlan(sourceDir);
  if (!fresh) {
    console.error(chalk.red(`No migration-plan.json found in ${sourceDir}`));
    return 1;
  }
  const existing = loadPlan(dir);
  const { plan, carried, folded, keptUncaptured } = mergePlanDecisions(fresh, existing);
  savePlan(dir, plan);

  if (!existing) {
    console.log(`${chalk.green("✓")} plan written to ${dir} (nothing to merge)`);
    return 0;
  }
  console.log(`${chalk.green("✓")} merged into ${dir} — ${carried.length} decision(s) kept`);
  if (folded.length) {
    console.log(chalk.yellow(`  folded duplicate rows (same component, two names): ${folded.join(", ")}`));
  }
  if (keptUncaptured.length) {
    console.log(
      chalk.yellow(`  kept although no longer in the capture: ${keptUncaptured.join(", ")}`),
    );
  }
  return 0;
}

/**
 * `parity plan page <path>` — the per-page worksheet. The unit of work a migration actually
 * closes is a page, not a global queue: without this the orchestrator triages the whole repo and
 * files whatever it finds, so no page ever finishes.
 */
export function planPageCommand(
  dir: string,
  path: string,
  opts: { cand?: string; json?: boolean },
): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const page = pagePlan(plan, path, opts.cand, dir);
  if (!page) {
    console.error(chalk.red(`No page matching "${path}" in the plan`));
    console.error(chalk.gray(`  known pages: ${plan.pages.map((p) => p.path).join(", ")}`));
    return 1;
  }

  if (opts.json) {
    console.log(JSON.stringify(page, null, 2));
    return 0;
  }

  console.log(
    chalk.bold(`\n${page.path} ${chalk.gray(`(${page.kind})`)} — ${page.status}`) +
      (page.ready ? chalk.green("  ready") : ""),
  );

  if (page.tasks === null) {
    console.log(
      chalk.yellow(
        "\n  This plan has no page/component edges — it predates them. Re-run `parity migrate` to get per-page work.\n",
      ),
    );
    return 0;
  }

  if (page.tasks.length === 0) {
    console.log(chalk.gray("\n  The capture saw no components on this page.\n"));
    return 0;
  }

  const order: Disposition[] = ["build", "validate", "upgrade", "as-is", "settled"];
  for (const d of order) {
    const rows = page.tasks.filter((t) => t.disposition === d);
    if (!rows.length) continue;
    console.log(`\n${DISPOSITION_STYLE[d](chalk.bold(d))} (${rows.length})`);
    for (const t of rows) {
      console.log(`  ${t.name} ${chalk.gray(`(${t.scope}, ${t.origin}, ${t.status})`)}`);
      if (t.note) console.log(chalk.gray(`    why: ${t.note}`));
      if (t.against?.kind === "reference" || t.against?.kind === "design") {
        console.log(chalk.cyan(`    ${t.against.kind}: ${t.against.url}`));
      }
      // Source BEFORE the command, deliberately: the file says what the component is, the
      // command only says where the target differs. Printed on `validate` rows as well as
      // `build` ones — a defect on an already-ported component is still a porting task, and
      // the rows worked from the command alone are the ones that come back three times.
      if (t.source) console.log(chalk.green(`    source: ${t.source}`));
      if (t.command) console.log(chalk.gray(`    $ ${t.command}`));
    }
  }

  if (page.counts.validate > 0 && !opts.cand) {
    console.log(chalk.yellow("\n  Pass --cand <url> to get runnable `parity section` commands."));
  }
  console.log("");
  return 0;
}

/**
 * `parity plan status` — the migration inventory. Answers, in one place: which
 * components need no further work, which remain, and which pages have code but
 * no published content. The orchestrator reads this before triaging so it works
 * on what is actually missing instead of linting whatever the repo contains.
 */
export function planStatusCommand(dir: string, asJson: boolean): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    console.error(
      chalk.yellow(
        "Run `parity migrate --url <prod>` first — without a plan there is no inventory.",
      ),
    );
    return 1;
  }
  const p = planProgress(plan);

  const provenance = provenanceCounts(plan);
  const touches = totalTouches(plan);

  if (asJson) {
    console.log(
      JSON.stringify(
        { url: plan.url, target: plan.target.name, ...p, provenance, touches },
        null,
        2,
      ),
    );
    return 0;
  }

  const c = p.components;
  console.log(
    chalk.bold(`\nMigration plan — ${plan.url}${plan.target.name ? ` → ${plan.target.name}` : ""}`),
  );
  // Only shown when present, so plans that never used the status print exactly as before.
  const vanished = c.byStatus.vanished ? `, ${chalk.gray(`${c.byStatus.vanished} vanished`)}` : "";
  console.log(
    `\n${chalk.bold("Components")} (${c.total}): ` +
      `${chalk.green(`${c.byStatus.done} done`)}, ` +
      `${chalk.yellow(`${c.byStatus.partial} partial`)}, ` +
      `${chalk.red(`${c.byStatus.pending} pending`)}, ` +
      `${chalk.cyan(`${c.byStatus.upgrade} upgrade`)}, ` +
      `${chalk.gray(`${c.byStatus["as-is"]} as-is`)}, ` +
      `${chalk.gray(`${c.byStatus.skipped} skipped`)}${vanished}`,
  );
  // Reported apart from `settled`: "we tolerated a difference" and "we did it better" are the
  // two lines a stakeholder asks about, and both look like "not equal" to the visual diff.
  if (c.accepted.upgrade.length) {
    console.log(chalk.cyan(`  deliberately ahead of prod: ${c.accepted.upgrade.join(", ")}`));
  }
  if (c.accepted.asIs.length) {
    console.log(chalk.gray(`  divergence accepted: ${c.accepted.asIs.join(", ")}`));
  }
  // The two run-level numbers the plan can answer, printed with the inventory
  // because they are what says whether the NEXT migration will be cheaper —
  // and neither is derivable from the component statuses.
  if (provenance.library > 0 || provenance.built > 0) {
    const unrecorded =
      provenance.unrecorded > 0 ? chalk.dim(`, ${provenance.unrecorded} unrecorded`) : "";
    console.log(
      `  reuse: ${chalk.green(`${provenance.library} from the library`)}, ${provenance.built} written here${unrecorded}`,
    );
  }
  if (touches > 0) {
    console.log(chalk.dim(`  human touches: ${touches} across this migration`));
  }
  if (c.settledByStatus.done.length) {
    console.log(chalk.green(`  ported and validated: ${c.settledByStatus.done.join(", ")}`));
  }
  if (c.settledByStatus.skipped.length) {
    console.log(chalk.gray(`  skipped: ${c.settledByStatus.skipped.join(", ")}`));
  }
  if (c.settledByStatus.vanished.length) {
    console.log(
      chalk.gray(`  gone from prod, shipped disabled: ${c.settledByStatus.vanished.join(", ")}`),
    );
  }
  for (const r of c.remaining) {
    const tag = r.status === "partial" ? chalk.yellow("partial") : chalk.red("pending");
    console.log(`  ${tag}  ${r.name} ${chalk.gray(`(${r.scope}, ${r.origin})`)}`);
  }

  const pg = p.pages;
  console.log(
    `\n${chalk.bold("Pages")} (${pg.total}): ` +
      `${chalk.green(`${pg.byStatus.done} done`)}, ` +
      `${chalk.yellow(`${pg.byStatus.code} code-only`)}, ` +
      `${chalk.red(`${pg.byStatus.pending} pending`)}, ` +
      `${chalk.gray(`${pg.byStatus.skipped} skipped`)}`,
  );
  if (pg.awaitingContent.length) {
    console.log(chalk.yellow(`  awaiting CMS content: ${pg.awaitingContent.join(", ")}`));
  }
  for (const r of pg.remaining.filter((r) => r.status === "pending")) {
    console.log(`  ${chalk.red("pending")}  ${r.path} ${chalk.gray(`(${r.kind})`)}`);
  }
  console.log("");
  return 0;
}

const COLUMN_ORDER: PageColumn[] = ["triage", "backlog", "building", "review", "done"];

const COLUMN_STYLE: Record<PageColumn, (s: string) => string> = {
  triage: chalk.magenta,
  backlog: chalk.red,
  building: chalk.yellow,
  review: chalk.cyan,
  done: chalk.green,
  skipped: chalk.gray,
};

/**
 * `parity plan board` — the migration as a per-page kanban. Lanes are DERIVED from each page's
 * components (see `pageColumn`), so the board cannot claim a page is done while a component it
 * needs is still missing. Read-only.
 */
export async function planBoardCommand(
  dirs: string | string[],
  opts: { cand?: string; json?: boolean; board?: string; repo?: string; fixes?: string },
): Promise<number> {
  const list = typeof dirs === "string" ? [dirs] : dirs;
  const scoped = [];
  for (const scope of list) {
    const plan = loadPlan(scope);
    if (!plan) {
      console.error(chalk.red(`No migration-plan.json found in ${scope}`));
      console.error(chalk.yellow("Run `parity migrate --url <prod>` first — no plan, no board."));
      return 1;
    }
    scoped.push({ scope, plan });
  }
  const dir = list[0]!;
  const plan = scoped[0]!.plan;

  const board: Board & { conflicts?: ScopeConflict[] } =
    scoped.length > 1 ? mergeScopedBoards(scoped, opts.cand) : planBoard(plan, opts.cand);
  if (opts.json) {
    console.log(JSON.stringify(board, null, 2));
    return 0;
  }

  console.log(chalk.bold(`\nBoard — ${board.url}`));
  console.log(
    chalk.gray(
      `${board.sampled} sampled page(s) — the capture's sample, not every URL on the site.`,
    ),
  );

  if (board.shell.length) {
    console.log(
      `\n${chalk.bold("shell")} ${chalk.gray("(global — blocks every page)")}: ${chalk.yellow(
        board.shell.join(", "),
      )}`,
    );
  }

  for (const column of COLUMN_ORDER) {
    const cards = board.columns[column];
    if (!cards.length) continue;
    console.log(`\n${COLUMN_STYLE[column](chalk.bold(column))} (${cards.length})`);
    for (const card of cards) {
      const scope = card.scope ? chalk.cyan(`[${card.scope}] `) : "";
      console.log(`  ${scope}${card.path} ${chalk.gray(`(${card.kind})`)}`);
      if (card.blockers.length) {
        console.log(chalk.gray(`    blocked by: ${card.blockers.join(", ")}`));
      }
    }
  }

  const skipped = board.columns.skipped;
  if (skipped.length) {
    console.log(
      `\n${chalk.gray(`skipped (${skipped.length}): ${skipped.map((c) => (c.scope ? `[${c.scope}] ${c.path}` : c.path)).join(", ")}`)}`,
    );
  }

  if (board.conflicts?.length) {
    console.log(
      `\n${chalk.red.bold("conflicts")} ${chalk.gray("(same component, different state per scope — settle by hand)")}`,
    );
    for (const c of board.conflicts) {
      console.log(
        `  ${c.component}: ${c.rows.map((r) => `[${r.scope}] ${r.status} (${r.disposition})`).join(" vs ")}`,
      );
    }
  }

  if (board.unassigned.length) {
    console.log(
      `\n${chalk.bold("no page")} ${chalk.gray(
        "(in the code, not seen on any sampled page)",
      )}\n  ${chalk.gray(board.unassigned.join(", "))}`,
    );
  }
  console.log("");

  // The Studio push is reporting, never a gate: a board nobody can reach must not fail a
  // migration, so every failure degrades to the terminal render above and still exits 0.
  if (opts.board === "studio" && scoped.length > 1) {
    // Card ids are persisted back into ONE plan; with several there is no single owner to write
    // them to, so each scope pushes its own board.
    console.log(chalk.yellow("Studio board skipped — push one --dir at a time.\n"));
    return 0;
  }
  if (opts.board === "studio") {
    const cfg = studioConfigFromEnv();
    if (!cfg) {
      console.log(
        chalk.yellow(
          `Studio board skipped — ${STUDIO_LOGIN_HINT}. Showing the terminal board instead.\n`,
        ),
      );
      return 0;
    }
    try {
      const fixes = opts.fixes ? JSON.parse(readFileSync(opts.fixes, "utf8")) : undefined;
      const synced = await syncBoardToStudio(board, cfg, { repo: opts.repo, fixes });
      // Persist the card ids: the link has to survive a re-capture, or the next sync builds a
      // second board and the client's comments are orphaned on the old cards.
      let stored = 0;
      for (const [path, id] of Object.entries(synced.ids)) {
        if (setPageBoardItemId(plan, path, id)) stored += 1;
      }
      if (stored) savePlan(dir, plan);
      console.log(
        chalk.green(
          `Studio board synced — ${synced.created} created, ${synced.updated} updated, ${synced.skipped} skipped.\n`,
        ),
      );
    } catch (err) {
      console.log(
        chalk.yellow(
          `Studio board unavailable (${err instanceof Error ? err.message : String(err)}). Showing the terminal board instead.\n`,
        ),
      );
    }
  }
  return 0;
}

/**
 * `parity plan notes` — the client's input channel. They comment on a page's card in the Studio
 * ("this component should match the Brazil site, not Ecuador"); this reads those comments back so
 * the orchestrator can propose the matching plan change. With `--post`, writes a confirmation
 * back on the card so the client sees their note turned into a decision.
 */
export async function planNotesCommand(
  dir: string,
  opts: { json?: boolean; page?: string; post?: string },
): Promise<number> {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const cfg = studioConfigFromEnv();
  if (!cfg) {
    console.error(chalk.yellow(`Studio not configured — ${STUDIO_LOGIN_HINT}.`));
    return 1;
  }

  if (opts.post) {
    const page = plan.pages.find((p) => p.path === opts.page);
    if (!page?.boardItemId) {
      console.error(
        chalk.red(
          `No synced card for page "${opts.page}" — run \`parity plan board --board studio\` first`,
        ),
      );
      return 1;
    }
    await postParityComment(page.boardItemId, opts.post, cfg);
    console.log(`${chalk.green("✓")} comment posted on ${page.path}`);
    return 0;
  }

  const pages = plan.pages
    .filter((p) => p.boardItemId)
    .filter((p) => !opts.page || p.path === opts.page)
    .map((p) => ({ path: p.path, boardItemId: p.boardItemId as string }));
  if (!pages.length) {
    console.error(
      chalk.yellow("No page has a synced card yet — run `parity plan board --board studio` first."),
    );
    return 1;
  }

  const notes = await fetchClientNotes(pages, cfg);
  if (opts.json) {
    console.log(JSON.stringify({ notes }, null, 2));
    return 0;
  }
  if (!notes.length) {
    console.log(chalk.gray("\nNo open client notes.\n"));
    return 0;
  }
  console.log(chalk.bold(`\nClient notes (${notes.length})`));
  for (const n of notes) {
    console.log(`\n  ${chalk.cyan(n.path)} ${chalk.gray(n.createdAt)}`);
    for (const line of n.body.split("\n")) console.log(`    ${line}`);
  }
  console.log(
    chalk.gray(
      '\nThese are PROPOSALS. Apply with `parity plan set-reference` / `set-status`, then confirm with `parity plan notes --page <path> --post "<what you did>"`.\n',
    ),
  );
  return 0;
}

const PROVENANCES = ["library", "built"] as const;

/**
 * `parity plan set-provenance <name> <library|built>`.
 *
 * A multi-store rollout is priced on store N costing less than store N-1, and
 * the only mechanism that delivers that is reuse. Nothing recorded whether
 * reuse happened, so "the next one is cheaper" was an assertion. The porter
 * reports which it did; this writes it down.
 */
export function planSetProvenanceCommand(dir: string, name: string, provenance: string): number {
  if (!PROVENANCES.includes(provenance as (typeof PROVENANCES)[number])) {
    console.error(
      chalk.red(`Invalid provenance "${provenance}". Use one of: ${PROVENANCES.join(", ")}`),
    );
    return 1;
  }
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const component = setComponentProvenance(plan, name, provenance as (typeof PROVENANCES)[number]);
  if (!component) {
    console.error(chalk.red(`No component matching "${name}" in the plan`));
    return 1;
  }
  savePlan(dir, plan);
  console.log(`${chalk.green("✓")} ${component.name} → ${provenance}`);
  return 0;
}

/**
 * `parity plan touch <page>` — count one human intervention.
 *
 * The metric that decides whether the loop is converging is how often a person
 * has to point at a defect the tooling did not surface. One real page took
 * fourteen rounds of pasted screenshots. A counter is enough: the magnitude is
 * the signal, not the transcript.
 */
export function planTouchCommand(dir: string, page: string, opts: { json?: boolean }): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const count = recordTouch(plan, page);
  savePlan(dir, plan);
  if (opts.json) {
    console.log(JSON.stringify({ page, touches: count, total: totalTouches(plan) }));
  } else {
    console.log(
      `${chalk.green("✓")} ${page} → ${count} human touch(es); ${totalTouches(plan)} in this migration`,
    );
  }
  return 0;
}

/** Basename (or parent dir for `index.*`) → repo-relative path, for every code file under `src/`. */
function indexTargetFiles(dir: string): Map<string, string> {
  const out = new Map<string, string>();
  const root = existsSync(join(dir, "src")) ? join(dir, "src") : dir;
  const walk = (d: string) => {
    for (const n of readdirSync(d)) {
      if (n === "node_modules" || n.startsWith(".") || n === "dist") continue;
      const abs = join(d, n);
      if (statSync(abs).isDirectory()) walk(abs);
      else if (/\.(tsx?|jsx?)$/.test(n)) {
        const stem = basename(n, extname(n));
        const k = key(stem === "index" ? basename(d) : stem);
        if (!out.has(k)) out.set(k, abs.slice(dir.length + 1));
      }
    }
  };
  walk(root);
  return out;
}

/**
 * `parity plan reconcile` — catch the plan up with evidence the run left in `<dir>`
 * (`migration.json`, `events.jsonl`, the plan's own verifications, the closing report, hunt/known.json
 * and, with `--target-dir`, the target repo's files). Prints the proposed moves and why every other
 * row was held; `--apply` writes the moves through the same setters as `set-status`.
 */
export function planReconcileCommand(
  dir: string,
  opts: { apply?: boolean; targetDir?: string; report?: string },
): number {
  const plan = loadPlan(dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${dir}`));
    return 1;
  }
  const readJson = <T = ReconcileState>(p: string, fallback: T): T => {
    try {
      return existsSync(p) ? (JSON.parse(readFileSync(p, "utf8")) as T) : fallback;
    } catch {
      return fallback;
    }
  };
  const evFile = join(dir, "events.jsonl");
  const events = existsSync(evFile)
    ? readFileSync(evFile, "utf8")
        .split("\n")
        .flatMap((l) => {
          try {
            return l.trim() ? [JSON.parse(l)] : [];
          } catch {
            return [];
          }
        })
    : [];
  const state = readJson<ReconcileState & { phase?: string; queue?: unknown[] }>(join(dir, "migration.json"), {});
  const heldList: { name: string; why: string }[] = [];
  const moves = proposePlanMoves(plan, state, events, heldList);

  // Evidence rules: each input that cannot be read stays null so the rule HOLDS instead of passing.
  const tdir = opts.targetDir && existsSync(opts.targetDir) ? opts.targetDir : null;
  const targetIdx = tdir ? indexTargetFiles(tdir) : null;
  const targetFiles = targetIdx
    ? new Map(
        plan.components.flatMap((c) => {
          const stem = c.file ? basename(c.file, extname(c.file)) : "";
          const hit = c.file && targetIdx.get(key(stem === "index" ? basename(join(c.file, "..")) : stem));
          return hit ? [[key(c.name), hit] as [string, string]] : [];
        }),
      )
    : null;
  let reportFile = opts.report;
  if (!reportFile) {
    // The newest paired run wherever the orchestrator wrote it (most live under .parity/runs); a
    // sweep report has no `issues` and would read as "no evidence" for every component.
    reportFile = discoverRuns(dir)
      .slice(0, 20)
      .find((r) => Array.isArray(readJson<{ issues?: unknown } | null>(r.reportPath, null)?.issues))?.reportPath;
  }
  const report = reportFile ? readJson<{ issues?: EvidenceInputs["issues"] } | null>(reportFile, null) : null;
  const knownRaw = readJson<{ items?: EvidenceInputs["known"] } | null>(join(dir, "hunt", "known.json"), null);
  const touched = new Set(moves.map((m) => key(m.name)));
  const ev = proposeEvidenceMoves(
    plan,
    {
      targetFiles,
      state,
      events,
      issues: report ? (report.issues ?? []) : null,
      queue: queueOf(dir, state),
      known: knownRaw ? (knownRaw.items ?? []) : null,
    },
    touched,
  );
  moves.push(...ev.moves);
  for (const h of [...heldList, ...ev.held]) console.log(`  held      ${h.name}: ${h.why}`);
  for (const m of moves) {
    const tag = m.kind === "page" ? "page     " : m.reopen ? "reopen   " : "component";
    const warn = m.kind === "component" && m.warn ? ` [${m.warn}]` : "";
    console.log(`  ${tag} ${m.name}: ${m.from} → ${m.to}  (${m.why})${warn}`);
    if (!opts.apply) continue;
    if (m.kind === "page") setPageStatus(plan, m.name, m.to);
    else setComponentStatus(plan, m.name, m.to, { note: m.note, source: m.source ?? "reconcile" });
    emitStatusChange(dir, { kind: m.kind, name: m.name, from: m.from, to: m.to }, "reconcile");
  }
  if (opts.apply && moves.length) savePlan(dir, plan);
  console.log(
    `${moves.length} move(s) ${opts.apply ? "applied" : "proposed — re-run with --apply to write them"}`,
  );
  return 0;
}

/**
 * `parity plan redo`: the plan's rows rebuilt from the sections the store declares, read from the recording (or a
 * capture that read them), merged into the plan on record. Dry-run unless `--apply`, like `plan reconcile`: what it
 * would add, keep and take out is printed first, and it writes nothing while an agent holds a page.
 */
export function planRedoCommand(dir: string, opts: { apply?: boolean; json?: boolean }): number {
  const r = redoPlan(dir, { write: Boolean(opts.apply), by: "cli" });
  if (opts.json) {
    console.log(JSON.stringify(r, null, 2));
    return "unavailable" in r || (opts.apply && !r.written) ? 1 : 0;
  }
  if ("unavailable" in r) {
    console.error(chalk.red(`plan redo: ${r.unavailable}`));
    return 1;
  }
  const c = r.counts;
  console.log(
    `plan redo (from the ${r.from}): ${r.pages.read} page(s) read, ${c.sections} declared section(s), ${c.instances} on their pages`,
  );
  console.log(
    `  rows ${c.rows.before} → ${c.rows.after}; rows per page (least/median/most) ${c.perPage.before.join("/")} → ${c.perPage.after.join("/")}`,
  );
  console.log(chalk.green(`  + ${r.added.length} added`) + (r.added.length ? `: ${r.added.slice(0, 20).join(", ")}${r.added.length > 20 ? " …" : ""}` : ""));
  console.log(`  = ${r.kept.length} kept${r.kept.length ? `: ${r.kept.join(", ")}` : ""}`);
  for (const f of r.folded) console.log(chalk.dim(`  ⤷ ${f.name} is part of ${f.into}`));
  for (const n of r.reopened) console.log(chalk.yellow(`  ↺ ${n} is work again: what was folded into it was never written`));
  for (const x of r.removed) console.log(chalk.yellow(`  - ${x.name} → vanished (${x.reason})`));
  for (const u of r.pages.unread) console.log(chalk.yellow(`  ! ${u.path}: not read (${u.why}); its rows stay as they are`));
  const thin = r.coverage.filter((p) => thinPage(p.after));
  if (thin.length)
    console.log(chalk.yellow(`  ! ${thin.length} page(s) still under the plan's minimum: ${thin.map((p) => p.path).join(", ")}`));
  if (r.blocked) {
    console.error(chalk.red(`  not written: ${r.blocked}. Redo it when no agent works.`));
    return opts.apply ? 1 : 0;
  }
  console.log(r.written ? chalk.green("  written to migration-plan.json") : chalk.dim("  dry run: --apply writes it"));
  return 0;
}
