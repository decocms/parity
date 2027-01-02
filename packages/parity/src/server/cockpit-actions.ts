import { spawn } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitStatusChange } from "../events.ts";
import {
  type ComponentStatus,
  type PageStatus,
  loadPlan,
  planProgress,
  savePlan,
  setComponentReference,
  setComponentStatus,
  setPageStatus,
} from "../migrate/plan.ts";
import {
  type ProdVaries,
  pageVariesState,
  readProdVaries,
  variesOfPage,
} from "../migrate/prod-varies.ts";
import { measureComponents, planRows } from "../migrate/progress.ts";
import { remoteRepo } from "./cockpit-settings.ts";
import { UNMARKED } from "../hub/hub-mark.ts";

/**
 * The cockpit's writes to the plan, and the migration summary its overview
 * reads. Writes go through the SAME functions as `parity plan set-status` /
 * `set-page-status`, so a status set in the UI is the status the orchestrator
 * reads — there is no second copy of "done" anywhere.
 *
 * `as-is` and `upgrade` are user decisions (AGENTS.md): an agent that sets them
 * itself is how a real gap disappears from view. The UI is where a person
 * makes them.
 */

export const COMPONENT_STATUSES: ComponentStatus[] = [
  "pending",
  "partial",
  "done",
  "as-is",
  "upgrade",
  "skipped",
  "vanished",
];
export const PAGE_STATUSES: PageStatus[] = ["pending", "code", "done", "skipped"];

// biome-ignore lint/suspicious/noExplicitAny: migration.json has no schema type, only the SKILL.md jsonc
function readState(planDir: string): Record<string, any> | null {
  try {
    return JSON.parse(readFileSync(join(planDir, "migration.json"), "utf8"));
  } catch {
    return null;
  }
}

const gh = (repo: unknown) =>
  typeof repo === "string" && /^[\w.-]+\/[\w.-]+$/.test(repo) ? `https://github.com/${repo}` : null;

/**
 * Production's own variation on a page (#908), as the pages screen shows it: the state over its viewports and the
 * regions that vary. `unchecked` with no measurement, never `steady`.
 */
function pageVaries(v: ProdVaries | null, path: string) {
  const mine = variesOfPage(v, path);
  return {
    state: pageVariesState(mine),
    regions: mine.reduce((s, p) => s + (p.state === "varies" ? p.regions.length : 0), 0),
  };
}

/** The "migrating X to Y" header, links, and where the migration stands. */
export function migrationOverview(planDir: string) {
  const state = readState(planDir);
  const plan = loadPlan(planDir);
  if (!state && !plan) return null;
  const targetRepo = state?.target?.repo ?? null;
  const sourceRepo = state?.source?.repo ?? null;
  const stack = Array.isArray(state?.stack) ? state.stack : [];
  const rows = plan ? planRows(plan) : [];
  const varies = readProdVaries(
    existsSync(join(planDir, "golden")) ? join(planDir, "golden") : undefined,
  );
  const inUse = new Map(rows.map((r) => [r.name, r.inUse]));
  // The checkout's own remote is what the repo IS; migration.json is what it
  // was told (one named its Conductor workspace instead of the repo). Prefer
  // the remote; flag the disagreement.
  const remote = remoteUrl(state?.target?.dir ?? null);
  const targetUrl = remote ?? gh(targetRepo);
  const repoMismatch = Boolean(remote && gh(targetRepo) && remote !== gh(targetRepo));
  return {
    source: {
      kind: state?.source?.kind ?? plan?.source?.kind ?? null,
      prodUrl: state?.source?.prodUrl ?? plan?.url ?? null,
      repo: sourceRepo,
      repoUrl: state?.source?.repoUrl ?? gh(sourceRepo),
    },
    target: {
      name: state?.target?.name ?? plan?.target?.name ?? null,
      repo: remote ? remote.replace("https://github.com/", "") : targetRepo,
      repoUrl: targetUrl,
      declaredRepo: repoMismatch ? targetRepo : null,
      dir: state?.target?.dir ?? null,
    },
    phase: state?.phase ?? null,
    stage: state?.stage ?? null,
    round: state?.round ?? null,
    currentPage: state?.currentPage ?? null,
    budget: state?.budget ?? null,
    parity: state?.parity ?? null,
    gates: state?.conventions?.gates ?? [],
    rules: state?.conventions?.rules?.length ?? 0,
    stack: stack.map((s: Record<string, unknown>) => ({
      ...s,
      prUrl: targetUrl && s.pr ? `${targetUrl}/pull/${s.pr}` : null,
      issueUrl: targetUrl && s.issue ? `${targetUrl}/issues/${s.issue}` : null,
    })),
    progress: plan ? planProgress(plan) : null,
    // Status is what someone decided; `verified` is what was measured. Shown
    // apart: 17 rows "done" with nothing verified is a different migration
    // from 17 verified ones, and one number would hide which this is.
    // A page's `status` is its page-level gate; `measure` is the component ruler on that page.
    // Two numbers, never merged: a page can be done with most of its components unmeasured.
    pages: (plan?.pages ?? []).map((p) => ({
      path: p.path,
      kind: p.kind,
      status: p.status ?? "pending",
      measure: measureComponents(rows.filter((r) => p.components?.includes(r.name))),
      varies: pageVaries(varies, p.path),
    })),
    components: (plan?.components ?? []).map((c) => ({
      name: c.name,
      scope: c.scope,
      status: c.status,
      verified: c.verified?.verdict ?? null,
      verifiedAt: c.verified?.at ?? null,
      inUse: inUse.get(c.name) ?? false,
      provenance: c.provenance ?? null,
    })),
    capturedAt: plan?.timestamp ?? null,
    reindex: lastJob(planDir, "reindex"),
  };
}

export interface Decision {
  /** Why (as-is) or what improves (upgrade) — the reason a divergence is not a gap. */
  note?: string;
  /** A reference site to validate against instead of prod. */
  url?: string;
  /** A design to follow (a Figma link). */
  design?: string;
}

export function setComponent(
  planDir: string,
  name: string,
  status: string,
  decision: Decision = {},
) {
  if (!COMPONENT_STATUSES.includes(status as ComponentStatus)) {
    throw new Error(`status must be one of ${COMPONENT_STATUSES.join(", ")}`);
  }
  const url = decision.url?.trim() ?? "";
  const design = decision.design?.trim() ?? "";
  for (const u of [url, design]) {
    if (u && !/^https?:\/\//.test(u)) throw new Error(`not a URL: ${u}`);
  }
  const plan = loadPlan(planDir);
  if (!plan) throw new Error("no migration-plan.json");
  const note = decision.note?.trim() ?? "";
  // The note goes in with the status so `vanished`'s note requirement sees it.
  const before = new Map(plan.components.map((x) => [x, x.status]));
  const c = setComponentStatus(plan, name, status as ComponentStatus, { note });
  if (!c) throw new Error(`no component "${name}" in the plan`);
  if (note || url || design) {
    setComponentReference(plan, name, {
      url,
      selector: c.reference?.selector ?? null,
      note,
      ...(design ? { design } : {}),
    });
  }
  savePlan(planDir, plan);
  emitStatusChange(
    planDir,
    { kind: "component", name: c.name, from: before.get(c) ?? null, to: status },
    "cockpit",
  );
  return c;
}

/** A person pointed at the right element on prod — pin it (see `selectorPinned`). */
export function setComponentSelector(planDir: string, name: string, selector: string) {
  const sel = selector.trim();
  if (!sel || sel.length > 500) throw new Error("a selector is required");
  const plan = loadPlan(planDir);
  if (!plan) throw new Error("no migration-plan.json");
  const c = plan.components.find((x) => x.name === name);
  if (!c) throw new Error(`no component "${name}" in the plan`);
  c.selector = sel;
  c.selectorPinned = true;
  savePlan(planDir, plan);
  return c;
}

/** The capture's own record of a component — where the plan has no selector,
 *  the capture still knows where it was found on prod. */
function captured(planDir: string, host: string, name: string) {
  const file = join(planDir, host, "capture.json");
  if (!existsSync(file)) return null;
  try {
    const cap = JSON.parse(readFileSync(file, "utf8"));
    const rows: Array<Record<string, unknown>> = Array.isArray(cap.components)
      ? cap.components
      : [];
    return rows.find((r) => r.role === name || r.name === name) ?? null;
  } catch {
    return null;
  }
}

/** One component: where it is on prod, what was decided, and a captured shot. */
export function componentDetail(planDir: string, name: string) {
  const plan = loadPlan(planDir);
  if (!plan) return null;
  const c = plan.components.find((x) => x.name === name);
  if (!c) return null;
  const host = (() => {
    try {
      return new URL(plan.url).host;
    } catch {
      return "";
    }
  })();
  const cap = host ? captured(planDir, host, name) : null;
  const shot =
    typeof cap?.screenshotPath === "string" && existsSync(cap.screenshotPath)
      ? cap.screenshotPath
      : null;
  const styles = (cap?.computedStyles ?? {}) as Record<string, string>;
  return {
    name: c.name,
    scope: c.scope,
    status: c.status,
    reference: c.reference ?? null,
    verified: c.verified ?? null,
    prodSelector: c.selector ?? (typeof cap?.selector === "string" ? cap.selector : null),
    selectorFrom: c.selectorPinned
      ? "picked"
      : c.selector
        ? "plan"
        : cap?.selector
          ? "capture"
          : null,
    // The capture only walks the page it was given; its rows carry no page.
    page: "/",
    hasShot: Boolean(shot),
    captured: cap ? { width: styles.width ?? null, height: styles.height ?? null } : null,
  };
}

export function componentShot(planDir: string, name: string): Buffer | null {
  const plan = loadPlan(planDir);
  if (!plan) return null;
  let host = "";
  try {
    host = new URL(plan.url).host;
  } catch {
    return null;
  }
  const cap = captured(planDir, host, name);
  const p = typeof cap?.screenshotPath === "string" ? cap.screenshotPath : null;
  // Only a file inside this migration's own capture dir — never an arbitrary path.
  if (!p || !resolve(p).startsWith(resolve(join(planDir, host)))) return null;
  return existsSync(p) ? readFileSync(p) : null;
}

export function setPage(planDir: string, path: string, status: string) {
  if (!PAGE_STATUSES.includes(status as PageStatus)) {
    throw new Error(`status must be one of ${PAGE_STATUSES.join(", ")}`);
  }
  const plan = loadPlan(planDir);
  if (!plan) throw new Error("no migration-plan.json");
  const before = new Map(plan.pages.map((x) => [x, x.status]));
  const p = setPageStatus(plan, path, status as PageStatus);
  if (!p) throw new Error(`no page "${path}" in the plan`);
  savePlan(planDir, plan);
  emitStatusChange(
    planDir,
    { kind: "page", name: p.path, from: before.get(p) ?? null, to: status },
    "cockpit",
  );
  return p;
}

const jobsDir = (planDir: string) => join(planDir, "jobs");

/** The newest job of a kind: running while its process lives, then its exit. */
export function lastJob(planDir: string, kind: string) {
  const dir = jobsDir(planDir);
  if (!existsSync(dir)) return null;
  const id = readdirSync(dir)
    .filter((d) => d.startsWith(`${kind}-`))
    .sort()
    .pop();
  if (!id) return null;
  const j = join(dir, id);
  const read = (f: string) => (existsSync(join(j, f)) ? readFileSync(join(j, f), "utf8") : null);
  const exit = read("exit");
  const pid = Number(read("pid") ?? 0);
  let alive = false;
  try {
    if (pid) {
      process.kill(pid, 0);
      alive = true;
    }
  } catch {
    alive = false;
  }
  const log = read("log") ?? "";
  return {
    id,
    startedAt: read("started"),
    status: exit !== null ? (Number(exit) === 0 ? "done" : "failed") : alive ? "running" : "failed",
    exit: exit !== null ? Number(exit) : null,
    log: log.slice(-3000),
  };
}

/**
 * Re-index the site's pages: a fresh capture, then `plan merge` into the
 * canonical plan. Merge, never overwrite — the plan carries decisions (ported,
 * as-is, upgrade, verified) no rerun can reproduce. Runs detached with its log
 * and exit in files, like a task, so a long capture survives the cockpit.
 */
export function startReindex(planDir: string) {
  const running = lastJob(planDir, "reindex");
  if (running?.status === "running") throw new Error("a re-index is already running");
  const state = readState(planDir);
  const plan = loadPlan(planDir);
  const url = state?.source?.prodUrl ?? plan?.url;
  if (!url) throw new Error("no prod URL in migration.json or the plan");
  const target = state?.target?.name ?? plan?.target?.name;
  const id = `reindex-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14)}`;
  const dir = join(jobsDir(planDir), id);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(jobsDir(planDir), ".gitignore"), "*\n");
  writeFileSync(join(dir, "started"), new Date().toISOString());
  const host = new URL(url).host;
  const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
  // The CLI this cockpit is running from — the same version does the capture.
  const cli = `${q(process.execPath)} ${q(resolve(process.argv[1] ?? ""))}`;
  const out = join(dir, "capture");
  const sh = [
    `${cli} capture --url ${q(url)}${target ? ` --target ${q(target)}` : ""} --out ${q(out)} --refresh`,
    `${cli} plan merge ${q(join(out, host))} --dir ${q(resolve(planDir))}`,
  ].join(" && ");
  const child = spawn(
    "sh",
    ["-c", `(${sh}) > ${q(join(dir, "log"))} 2>&1; echo $? > ${q(join(dir, "exit"))}`],
    {
      env: { ...process.env, ...UNMARKED },
      detached: true,
      stdio: "ignore",
    },
  );
  child.unref();
  writeFileSync(join(dir, "pid"), String(child.pid ?? ""));
  return lastJob(planDir, "reindex");
}

/** Where the target repo's own git says it lives — an SSH host alias
 *  (`git@github-work:owner/name.git`) included. */
export function remoteUrl(dir: string | null): string | null {
  if (!dir) return null;
  const last = remotes.get(dir);
  if (last && Date.now() - last.at < REMOTE_TTL_MS) return last.url;
  const r = remoteRepo(dir);
  const url = r ? `https://github.com/${r}` : null;
  // Only what was found: a repository without a remote gets one while the setup runs.
  if (url) remotes.set(dir, { url, at: Date.now() });
  return url;
}
/** The overview is polled and a clone's remote hardly ever changes: a git process per read is time the hub stands still. */
const REMOTE_TTL_MS = 60_000;
const remotes = new Map<string, { url: string; at: number }>();
