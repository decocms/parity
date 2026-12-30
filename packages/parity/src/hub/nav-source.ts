/**
 * The modes of `nav-strategy` when the contract keeps the source's navigation (#999 a): measured on production
 * by `parity nav-modes`, never chosen by an agent. A route nothing could measure is the owner's to say, in one
 * question for all of them; it is never guessed.
 *
 * The plan step measures (`recordNavigation`), so the first porters have the modes; `nav-strategy` asks for what
 * is left (`sourceModes`). Both go by `qa/nav-strategy/measured.json`: a route with a reading there, also one that
 * could not be told, is never clicked again on the same site, and the owner's answer is read against it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NavMode, NavReading } from "../engine/nav-modes.ts";
import { normPath } from "../migrate/coverage.ts";
import { type PlanPage, loadPlan, savePlan } from "../migrate/plan.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { filterInScope, resolveRoutesScope } from "../scope/routes.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import type { PageLoopDeps } from "./page-loop.ts";

/** What the question blocks: how its answer is found again. */
const UNMEASURED = "nav-strategy: unmeasured routes";

export type SourceModes =
  | { modes: Array<{ path: string; mode: NavMode; reason: string }> }
  | { waiting: string; reason: string }
  | { failed: string };

/** The owner's words: one mode for every route the question named, or `/path=mode` for each. Pure. */
export function readModes(answer: string, named: string[]): Map<string, NavMode> {
  const word = answer.trim().toLowerCase();
  if (word === "spa" || word === "reload") return new Map(named.map((p) => [normPath(p), word]));
  const out = new Map<string, NavMode>();
  for (const [, path = "", mode] of answer.matchAll(/(\/[^\s=,;]*)\s*=\s*(spa|reload)\b/gi))
    if (named.some((p) => normPath(p) === normPath(path)))
      out.set(normPath(path), mode?.toLowerCase() as NavMode);
  return out;
}

interface Source {
  dir: string;
  pages: PlanPage[];
  prodUrl: string;
  signal: AbortSignal;
}
type Deps = { parity: PageLoopDeps["parity"] };

const reading = (routes: NavReading[], path: string) =>
  routes.find((r) => normPath(r.path) === normPath(path));

/** Every reading on record for this site, with the undecided pages that had none measured now. */
async function measure(o: Source, deps: Deps): Promise<{ routes: NavReading[] } | { why: string }> {
  const file = join(o.dir, "qa", "nav-strategy", "measured.json");
  const kept = readJson<{ url: string; routes: NavReading[] }>(file);
  const routes = kept?.url === o.prodUrl && Array.isArray(kept.routes) ? kept.routes : [];
  const missing = o.pages.filter((p) => !p.navigation && !reading(routes, p.path));
  if (!missing.length) return { routes };
  const only = missing.map((p) => p.path).join(",");
  const r = await deps.parity(
    ["nav-modes", "--url", o.prodUrl, "--dir", o.dir, "--only", only, "--json"],
    o.signal,
  );
  let out: { routes?: NavReading[]; error?: string } = {};
  try {
    out = JSON.parse(r.out.slice(r.out.indexOf("{"), r.out.lastIndexOf("}") + 1));
  } catch {
    /* said below: no routes is no measurement */
  }
  if (!Array.isArray(out.routes))
    return {
      why: `production's navigation was not measured (exit ${r.exit}): ${out.error ?? `${r.out}\n${r.err ?? ""}`.trim().slice(-300)}`,
    };
  const all = [...routes, ...out.routes];
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ url: o.prodUrl, routes: all }, null, 2));
  return { routes: all };
}

const asProduction = (m: NavReading | undefined) =>
  m?.mode === "spa" || m?.mode === "reload"
    ? { mode: m.mode, reason: `as production: ${m.reason}` }
    : null;

/** What the plan step's end says about it. `left`: pages in scope with no mode yet. */
export interface RecordedNavigation {
  recorded: number;
  left: string[];
  /** Why nothing could be measured. The plan stands: `nav-strategy` measures again, and asks. */
  reason?: string;
}

/** Measure the plan's undecided pages in scope and record the modes on their rows. It asks nothing. */
export async function recordNavigation(
  o: Omit<Source, "pages">,
  deps: Deps,
): Promise<RecordedNavigation> {
  const inScope = () => {
    const routes = resolveRoutesScope(o.dir);
    const plan = loadPlan(o.dir);
    const pages = filterInScope(
      (plan?.pages ?? []).filter((p) => p.status !== "skipped"),
      routes.state === "valid" ? routes.scope : null,
      (p) => p.path,
    ).kept;
    return { plan, pages };
  };
  const m = await measure({ ...o, pages: inScope().pages }, deps).catch((e: Error) => ({
    why: e.message,
  }));
  return withWriteLock(o.dir, () => {
    const { plan, pages } = inScope();
    let recorded = 0;
    for (const p of "routes" in m ? pages : []) {
      const mode = p.navigation
        ? null
        : asProduction(reading((m as { routes: NavReading[] }).routes, p.path));
      if (!mode) continue;
      p.navigation = mode;
      recorded++;
    }
    if (plan && recorded) savePlan(o.dir, plan);
    const left = pages.filter((p) => !p.navigation).map((p) => p.path);
    return { recorded, left, ...("why" in m ? { reason: m.why } : {}) };
  });
}

/** A mode for every page, recorded ones first. */
export async function sourceModes(o: Source, deps: Deps): Promise<SourceModes> {
  const asked = readQuestions(o.dir)
    .filter((q) => q.blocks === UNMEASURED)
    .at(-1);
  if (asked?.status === "open") return { waiting: asked.id, reason: `${asked.id} is open` };
  const measured = await measure(o, deps);
  if ("why" in measured) return { failed: measured.why };
  const { routes } = measured;
  const said = readModes(
    String(asked?.answer ?? ""),
    routes.filter((r) => !r.mode).map((r) => r.path),
  );
  const modes: Array<{ path: string; mode: NavMode; reason: string }> = [];
  const left: string[] = [];
  for (const p of o.pages) {
    const m = reading(routes, p.path);
    const production = asProduction(m);
    const owner = said.get(normPath(p.path));
    if (p.navigation) modes.push({ path: p.path, ...p.navigation });
    else if (owner)
      modes.push({ path: p.path, mode: owner, reason: `the owner said, ${asked?.id}` });
    else if (production) modes.push({ path: p.path, ...production });
    else left.push(`${p.path} (${m?.reason ?? "not in the measurement"})`);
  }
  if (!left.length) return { modes };
  const again = asked ? `"${asked.answer}" does not say it for every route. ` : "";
  const q = parkQuestion(o.dir, {
    ...{ kind: "judgement", phase: "nav-strategy", applied: "blocked", blocks: UNMEASURED },
    options: ["spa", "reload"],
    question:
      `${again}How do links to these routes navigate on production? Nobody could measure it: ${left.join("; ").slice(0, 1_500)}. Answer "spa" (in place) or "reload" for all of them, or one each: "/a=spa, /b=reload".`.slice(
        0,
        2_000,
      ),
  });
  if (!q.ok) return { failed: `the question could not be parked: ${q.error}` };
  return { waiting: q.value.id, reason: `${left.length} route(s) could not be measured` };
}
