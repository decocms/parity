/**
 * The porting router's input, read from a `.parity/` directory: which components are in scope, what each one is
 * ported from and to, and what earlier runs did. Apart from the router so that stays a pure function.
 */
import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, resolve } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import type { MigrationEvent } from "../events.ts";
import { type UsageLine, summarizeUsage } from "../llm/usage.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  findPage,
  key,
  loadPlan,
} from "../migrate/plan.ts";
import { candidateMajor } from "../migrate/sources/deco-tanstack.ts";
import { classifyImports } from "../migrate/sources/project.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { sectionName } from "../migrate/vtex/decofile.ts";
import { readQuestions } from "../questions.ts";
import { inScope, resolveRoutesScope } from "../scope/routes.ts";
import { mergeScope } from "./auto-merge.ts";
import { readEvents, readJson, readJsonl } from "./data.ts";
import { hubLimits } from "./machines.ts";
import type { Json } from "./page-loop-record.ts";
import { AGENT_LIMITS } from "./page-loop-steps.ts";
import type {
  PortBatch,
  PortComponent,
  PortLimits,
  PortRun,
  PortingState,
} from "./porting-router.ts";
import { ceilingOf } from "./run-ceiling.ts";
import { folded } from "./section-keys.ts";
import { goesAlone, slicesOf, toPort } from "./slices.ts";

/**
 * PROVISIONAL, like `AGENT_LIMITS`: a guess for a home and a product page (about 20 components), not a
 * measurement. `state.budget.porting` replaces any of the three. Under the contract's own total (`budget.maxUsd`) none
 * applies by itself: the owner already said how much, every dispatch is held against it, and a second limit nobody
 * set stopped a real run with the money half spent.
 */
const PORTING_LIMITS: PortLimits = { usd: 80, turns: 2_400, dispatches: 60 };
const NO_LIMITS: PortLimits = {
  usd: Number.POSITIVE_INFINITY,
  turns: Number.POSITIVE_INFINITY,
  dispatches: Number.POSITIVE_INFINITY,
};
/** A file graph this large is an app, not a component: the porter gets this much and follows the rest itself. */
const MAX_FILES = 200;

export interface PortingInput extends PortingState {
  plan: MigrationPlan;
  state: Json;
  /** The source repo on this machine; null = the live page is the source. */
  sourceDir: string | null;
  /** What the active milestone names and the plan has no page for. */
  missing: string[];
}

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

/** `file` and every local file it reaches, as paths that exist. The import scan is the capture's own. */
export function sourceClosure(root: string, file: string): string[] {
  const seen = new Set<string>();
  const queue = [file];
  for (let f = queue.shift(); f !== undefined && seen.size < MAX_FILES; f = queue.shift()) {
    const at = posix.normalize(f);
    const found = ["", ".tsx", ".ts", ".jsx", ".js", "/index.tsx", "/index.ts"]
      .map((x) => at + x)
      .find((p) => !p.startsWith("..") && isFile(join(root, p)));
    if (!found || seen.has(found)) continue;
    seen.add(found);
    if (/\.[jt]sx?$/.test(found))
      queue.push(...classifyImports(readFileSync(join(root, found), "utf8"), found).imports);
  }
  return [...seen];
}

/**
 * Where the target keeps this component, by the target's own layout. Null = it has none the code knows, and
 * the porter chooses. The major decides for deco on TanStack: v8 moved sections out of `src/components/`.
 */
export function targetFile(
  targetDir: string,
  target: string | null,
  c: PlanComponent,
): string | null {
  const id = target ? (getTarget(target)?.id ?? null) : null;
  // A declared type (`site/sections/Hero.tsx`) is the source file of a section nobody has the code of.
  const from = (c.file ?? (/\.[jt]sx$/.test(c.liveType ?? "") ? c.liveType : null) ?? "").replace(
    /^(\.?\/)?((site|src)\/)?/,
    "",
  );
  // Named after a code file only: a VTEX IO row's file is the `.jsonc` of its block tree, which every block of
  // that page shares, so each would land on one file. `Hero/index.tsx` is the Hero, not an Index.
  const code = /\.[jt]sx?$/.test(from) ? from.replace(/\.[jt]sx?$/, "") : "";
  const own =
    basename(code) === "index" ? basename(dirname(code)).replace(/^\.$/, "") : basename(code);
  const name = (own || c.name).replace(/(^|[^A-Za-z0-9]+)([A-Za-z0-9])/g, (_, __, l: string) =>
    l.toUpperCase(),
  );
  const rel = /(?:^|\/)sections\/(.+)$/.exec(from)?.[1]?.replace(/\.[jt]sx?$/, ".tsx");
  if (id === "faststore-v4") return `src/components/sections/${name}/${name}.tsx`;
  // The key the content's decofiles name it by, decided before porting (`section-keys.ts`): its file is that key's.
  const decided = c.sectionKeys?.[0];
  if (id === "faststore-deco-file" && decided)
    return `src/components/sections/${sectionName(decided)}.tsx`;
  // Flat, as the template keeps its own (`Hero.tsx`): the block key `site/sections/<Name>.tsx` a decofile names is
  // then the file's own path, and a page written before its section was ported still finds it.
  if (id === "faststore-deco-file") return `src/components/sections/${rel ?? `${name}.tsx`}`;
  if (id !== "tanstack-deco") return null;
  const sections =
    (candidateMajor(targetDir) ?? 8) >= 8 ? "src/sections" : "src/components/sections";
  if (rel || !from) return `${sections}/${rel ?? `${name}.tsx`}`;
  return `src/components/${from.replace(/^(islands|components)\//, "").replace(/\.[jt]sx?$/, ".tsx")}`;
}

/** Why there is nothing to port this from; undefined = there is. */
function unknownSource(
  c: PlanComponent,
  sourceDir: string | null,
  live: boolean,
): string | undefined {
  if (c.file && sourceDir)
    return isFile(join(sourceDir, c.file))
      ? undefined
      : `its source file ${c.file} is not in the source repo`;
  if (c.reference?.designNode || c.reference?.url) return undefined;
  // What only shows when opened (a side menu) is nowhere on the page as it loads: its open recording is its source.
  if (c.opens?.length) return undefined;
  // Read off the page and not found in a repo is a component whose source nobody knows, unless the owner
  // settled that the page is the source, or the plan says that a third party's app renders it.
  if (c.selector && (live || c.origin === "live-only")) return undefined;
  // A section the live content names (`section-keys.ts`): the props its decofiles carry are what it renders.
  if (live && c.sectionKeys?.length) return undefined;
  if (c.file) return `the plan names ${c.file}, and no source repo is on this machine`;
  return c.selector
    ? "it was seen on the live page, and no source file is recorded for it"
    : "the plan has neither a source file nor a place on the live page for it";
}

/** The components in scope and why the scope cannot be told, when it cannot. */
function scopeOf(dir: string, state: Json, plan: MigrationPlan, events: MigrationEvent[]) {
  const routes = resolveRoutesScope(dir);
  const milestones = loadMilestones(dir).milestones;
  // Without an active one the owner's order says which comes first (`run-router.ts`, the same rule).
  const m = milestones.find((x) => x.id === state.activeMilestone) ?? milestones[0];
  const out = {
    rows: [] as PlanComponent[],
    missing: m?.missing ?? [],
    scope: undefined as string | undefined,
  };
  if (routes.state === "invalid")
    return {
      ...out,
      scope: `The route list cannot be read: ${routes.reason}. Fix it, then answer "retry".`,
    };
  // The slice the run entered porting for; with none, the whole milestone, as before there were slices.
  const paths = (slicesOf(events).at(-1) ?? m?.resolved ?? []).filter(
    (p) => routes.state === "none" || inScope(p, routes.scope),
  );
  const pages = paths.flatMap((p) => findPage(plan, p) ?? []);
  const blind = pages.filter((p) => !p.components?.length).map((p) => p.path);
  const names = new Set(pages.flatMap((p) => (p.components ?? []).map(key)));
  const known = new Set(plan.components.flatMap((c) => [c.name, c.liveName ?? c.name].map(key)));
  const lost = [...names].filter((n) => !known.has(n));
  const of = (c: PlanComponent) =>
    names.has(key(c.name)) || (!!c.liveName && names.has(key(c.liveName)));
  const trouble = !pages.length
    ? `No page of the plan is in scope (milestone ${m?.id ?? "none"}${out.missing.length ? `, not in the plan: ${out.missing.join(", ")}` : ""})`
    : blind.length
      ? `The plan has no component list for ${blind.join(", ")}`
      : lost.length
        ? `The plan has no row for ${lost.join(", ")}, which its pages name`
        : null;
  return {
    ...out,
    rows: [
      ...plan.components.filter((c) => c.scope === "global"),
      ...plan.components.filter((c) => c.scope !== "global" && of(c)),
    ],
    scope: trouble
      ? `${trouble}, so what to port is not known. Correct the milestone or capture the page again, then answer "retry".`
      : undefined,
  };
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : undefined);

export function runsOf(events: MigrationEvent[]): PortRun[] {
  const ends = new Map(events.flatMap((e) => (e.type === "port-end" ? [[e.id, e] as const] : [])));
  // A landing on a batch whose PR was merged without it (`port-stale`): it is not in the target, so it lands again.
  const stale = new Set(events.flatMap((e) => (e.type === "port-stale" ? [String(e.id)] : [])));
  return events.flatMap((s): PortRun[] => {
    if (s.type !== "port-start") return [];
    const e = ends.get(s.id);
    return [
      {
        ...{ id: String(s.id), step: s.step as PortRun["step"], startMs: Date.parse(s.ts) },
        ...(typeof s.component === "string" ? { component: s.component } : {}),
        ...(typeof s.sha === "string" ? { sha: s.sha } : {}),
        ...(typeof s.slot === "number" ? { slot: s.slot } : {}),
        ...(typeof s.batch === "string" ? { batch: s.batch } : {}),
        ...(e && Array.isArray(e.sent) ? { sent: e.sent.map(String) } : {}),
        ...(e
          ? {
              outcome: stale.has(String(s.id)) ? "stale" : String(e.outcome ?? "lost"),
              reason: typeof e.reason === "string" ? e.reason : undefined,
              costUsd: typeof e.costUsd === "number" ? e.costUsd : null,
              turns: typeof e.turns === "number" ? e.turns : null,
            }
          : {}),
      },
    ];
  });
}

/** `sha`: where its branch was after the last landing or fix. The last batch, while its work is not in the target. */
export function batchOf(
  events: MigrationEvent[],
): (PortBatch & { sha?: string; files: string[] }) | null {
  const b = events.filter((e) => e.type === "port-batch").at(-1);
  const mine = events.filter((e) => b && e.batch === b.batch);
  if (!b || mine.some((e) => e.type === "port-merged")) return null;
  const landed = mine.filter(
    (e) => e.type === "port-end" && e.step === "land" && e.outcome === "ok",
  );
  const moved = mine.filter(
    (e) =>
      e.type === "port-end" &&
      e.sha &&
      (e.step === "builder" || e.step === "bench" || landed.includes(e)),
  );
  const pr = mine.filter((e) => e.type === "port-pr").at(-1)?.pr as number | undefined;
  // The newer of the two decides: a PR that was closed and reopened is recorded again, and is open.
  const shut = mine.filter((e) => /^port-(pr|closed)$/.test(e.type) && e.pr === pr).at(-1);
  return {
    ...{ id: String(b.batch), branch: String(b.branch), pr },
    landed: [...new Set(landed.map((e) => String(e.component)))],
    closed: shut?.type === "port-closed",
    ...(shut?.type === "port-closed" ? { closedMs: Date.parse(shut.ts) || 0 } : {}),
    files: [...new Set(landed.flatMap((e) => (e.file ? [String(e.file)] : [])))],
    // The bench route too: on a branch with nothing else on it, the batch would move back to the base without it.
    fixed: moved.some((e) => e.step === "builder" || e.step === "bench"),
    sha: moved.at(-1)?.sha as string | undefined,
  };
}

/** Throws when the state or the plan cannot be read: unreadable is not "nothing to port". */
export function loadPorting(dirIn: string, admits: () => boolean): PortingInput {
  const dir = resolve(dirIn);
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state) throw new Error(`cannot read ${join(dir, "migration.json")}`);
  const plan = loadPlan(dir);
  if (!plan) throw new Error(`no migration-plan.json in ${dir}`);
  const root = [state.source?.repo, plan.source.dir].find(
    (d) => typeof d === "string" && existsSync(d),
  );
  const live = /^(live-only|design)$/.test(state.source?.confirmed ?? "");
  const sourceDir = live ? null : ((root as string | undefined) ?? null);
  const events = readEvents(dir);
  const { rows, missing, scope } = scopeOf(dir, state, plan, events);
  // A row whose section keys an earlier row ports is ported with it, once (`section-keys.ts`).
  const withOther = folded(plan);
  const ledger = summarizeUsage(readJsonl<Partial<UsageLine>>(join(dir, "llm-usage.jsonl")));
  const counted = num(events.filter((e) => e.type === "budget-usage").at(-1)?.used) ?? 0;
  const { maxBudgetUsd = 0, maxTurns = 0 } = AGENT_LIMITS.porter ?? {};
  const own = state.budget?.porting ?? {};
  const preset = ceilingOf(state)?.usd ? NO_LIMITS : PORTING_LIMITS;
  return {
    ...{ plan, state, sourceDir, missing, scope, admits },
    components: rows.map((c): PortComponent => {
      const todo = toPort(c) && !withOther.has(c.name);
      return {
        name: c.name,
        global: goesAlone(c),
        todo,
        files: c.file && sourceDir ? sourceClosure(sourceDir, c.file) : [],
        unknown: todo ? unknownSource(c, sourceDir, live) : undefined,
      };
    }),
    runs: runsOf(events),
    questions: readQuestions(dir),
    batch: batchOf(events),
    // Only where the hub may merge: a person who merges reviews it as they merge.
    review: "repo" in mergeScope(state, events),
    maxParallel: hubLimits(dir, num(state.budget?.maxParallel) ?? undefined).max,
    limits: {
      usd: num(own.usd) ?? preset.usd,
      turns: num(own.turns) ?? preset.turns,
      dispatches: num(own.dispatches) ?? preset.dispatches,
    },
    // The event is the timeline's reading, with the sessions; the ledger is newer. Neither may hide the other.
    tokens: {
      limit: num(state.budget?.tokens) ?? null,
      used: Math.max(counted, (ledger.tokens ?? 0) + (ledger.agents.tokens ?? 0)),
    },
    ceiling: { usd: maxBudgetUsd, turns: maxTurns },
  };
}
