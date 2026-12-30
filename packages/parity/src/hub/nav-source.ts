/**
 * The modes of `nav-strategy` when the contract keeps the source's navigation (#999 a): measured on production
 * by `parity nav-modes`, never chosen by an agent. A route nothing could measure is the owner's to say, in one
 * question for all of them; it is never guessed.
 *
 * The measurement is kept in `qa/nav-strategy/measured.json` until every route has a mode, so the owner's answer
 * is read against the routes the question named, and production is not clicked again for it.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { NavMode, NavReading } from "../engine/nav-modes.ts";
import { normPath } from "../migrate/coverage.ts";
import type { PlanPage } from "../migrate/plan.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { readJson } from "./data.ts";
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

/** A mode for every page, recorded ones first. */
export async function sourceModes(
  o: { dir: string; pages: PlanPage[]; prodUrl: string; signal: AbortSignal },
  deps: { parity: PageLoopDeps["parity"] },
): Promise<SourceModes> {
  const file = join(o.dir, "qa", "nav-strategy", "measured.json");
  const asked = readQuestions(o.dir)
    .filter((q) => q.blocks === UNMEASURED)
    .at(-1);
  if (asked?.status === "open") return { waiting: asked.id, reason: `${asked.id} is open` };
  const undecided = o.pages.filter((p) => !p.navigation);
  const kept = asked ? (readJson<{ routes: NavReading[] }>(file)?.routes ?? []) : [];
  const said = readModes(
    String(asked?.answer ?? ""),
    kept.filter((r) => !r.mode).map((r) => r.path),
  );
  let routes = kept;
  const of = (path: string) => routes.find((r) => normPath(r.path) === normPath(path));
  if (undecided.some((p) => !of(p.path))) {
    const r = await deps.parity(
      ["nav-modes", "--url", o.prodUrl, "--dir", o.dir, "--json"],
      o.signal,
    );
    const line = r.out.slice(r.out.indexOf("{"), r.out.lastIndexOf("}") + 1);
    let out: { routes?: NavReading[]; error?: string } = {};
    try {
      out = JSON.parse(line);
    } catch {
      /* said below: no routes is no measurement */
    }
    if (!Array.isArray(out.routes))
      return {
        failed: `production's navigation was not measured (exit ${r.exit}): ${out.error ?? `${r.out}\n${r.err ?? ""}`.trim().slice(-300)}`,
      };
    routes = out.routes;
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({ url: o.prodUrl, routes }, null, 2));
  }
  const modes: Array<{ path: string; mode: NavMode; reason: string }> = [];
  const left: string[] = [];
  for (const p of o.pages) {
    const m = of(p.path);
    const owner = said.get(normPath(p.path));
    if (p.navigation) modes.push({ path: p.path, ...p.navigation });
    else if (owner)
      modes.push({ path: p.path, mode: owner, reason: `the owner said, ${asked?.id}` });
    else if (m?.mode === "spa" || m?.mode === "reload")
      modes.push({ path: p.path, mode: m.mode, reason: `as production: ${m.reason}` });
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
