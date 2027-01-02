/**
 * The modes of `nav-strategy` when the contract keeps the source's navigation (#999 a): measured on production
 * by `parity nav-modes`, never chosen by an agent. A route no page links to loads as any address does (`reload`); one
 * whose link was there and nothing could measure is the owner's to say, in one
 * question for all of them (or as many as it can list: the rest are asked next); it is never guessed. Every answer
 * counts, in order: the owner may say it in parts, and one word covers only the routes its own question listed.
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
/** Characters of routes one question lists: a question holds 2,000, and every route it covers has to be shown. */
const LISTED = 1_300;

export type SourceModes =
  | { modes: Array<{ path: string; mode: NavMode; reason: string }> }
  | { waiting: string; reason: string }
  | { failed: string };

/**
 * The owner's words: one mode for every route the question named, or `/path=mode` for each. A route written out is
 * taken in any answer (`open`: all that nobody measured), so an earlier one can be corrected. Pure.
 */
function readModes(answer: string, named: string[], open: string[]): Map<string, NavMode> {
  const word = answer.trim().toLowerCase();
  if (word === "spa" || word === "reload") return new Map(named.map((p) => [normPath(p), word]));
  const out = new Map<string, NavMode>();
  for (const [, path = "", mode] of answer.matchAll(/(\/[^\s=,;]*)\s*=\s*(spa|reload)\b/gi))
    if (open.some((p) => normPath(p) === normPath(path)))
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

const asProduction = (m: NavReading | undefined): { mode: NavMode; reason: string } | null => {
  if (m?.mode === "spa" || m?.mode === "reload")
    return { mode: m.mode, reason: `as production: ${m.reason}` };
  // Production takes nobody there by a link, so there is no navigation to keep: it loads as any address does. Asked
  // instead, a person had nothing to answer from, and the run waited for them.
  return m?.unlinked ? { mode: "reload", reason: `production: ${m.reason}` } : null;
};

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
  const asked = readQuestions(o.dir).filter((q) => q.blocks === UNMEASURED);
  const open = asked.find((q) => q.status === "open");
  if (open) return { waiting: open.id, reason: `${open.id} is open` };
  const measured = await measure(o, deps);
  if ("why" in measured) return { failed: measured.why };
  const { routes } = measured;
  const unmeasured = routes.filter((r) => !r.mode).map((r) => r.path);
  const said = new Map<string, { mode: NavMode; by: string }>();
  for (const q of asked) {
    // A question from before `routes` was kept listed each one as `/path (why)`, and may have cut the list.
    const named = q.routes ?? unmeasured.filter((p) => q.question?.includes(` ${p} (`));
    for (const [path, mode] of readModes(String(q.answer ?? ""), named, unmeasured))
      said.set(path, { mode, by: q.id });
  }
  const modes: Array<{ path: string; mode: NavMode; reason: string }> = [];
  const left: string[] = [];
  for (const p of o.pages) {
    const production = asProduction(reading(routes, p.path));
    const owner = said.get(normPath(p.path));
    if (p.navigation) modes.push({ path: p.path, ...p.navigation });
    else if (owner)
      modes.push({ path: p.path, mode: owner.mode, reason: `the owner said, ${owner.by}` });
    else if (production) modes.push({ path: p.path, ...production });
    else left.push(p.path);
  }
  if (!left.length) return { modes };
  let room = LISTED;
  const listed = left.filter((p, i) => {
    room -= p.length + 2;
    return i === 0 || room >= 0;
  });
  const more = left.length - listed.length;
  const last = asked.at(-1);
  const again = last?.routes?.some((p) => left.includes(p))
    ? `"${String(last.answer).slice(0, 100)}" does not say it for every route. `
    : "";
  const rest = more ? ` ${more} more route(s) are not listed here and are asked next.` : "";
  const q = parkQuestion(o.dir, {
    code: "nav-unmeasured",
    ...{ kind: "judgement", phase: "nav-strategy", applied: "blocked", blocks: UNMEASURED },
    ...{ options: ["spa", "reload"], routes: listed },
    question: `${again}How do links to these ${listed.length} route(s) navigate on production? Nobody could measure it (qa/nav-strategy/measured.json says why): ${listed.join(", ")}. Answer "spa" (in place) or "reload" for all ${listed.length}, or one each: "/a=spa, /b=reload".${rest}`,
  });
  if (!q.ok) return { failed: `the question could not be parked: ${q.error}` };
  return { waiting: q.value.id, reason: `${left.length} route(s) could not be measured` };
}
