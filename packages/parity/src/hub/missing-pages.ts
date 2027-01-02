/**
 * Pages production has and nobody would build: a link of the header or the footer opens in production, answers 404
 * on the candidate, and the plan has no page for it. The finding is a card on the page that has the link; the page
 * itself goes into the plan here as `pending`, so the run works it and the link waits for it (`page-score.ts`).
 *
 * No question: the contract's scope is the route list, and the page is inside it. What the owner decided stands: a
 * page in the plan in any status (`skipped` too) is left as it is, and one outside `routes.json` is not added.
 * Nor is a product page when the plan has one: the template is there, and what is missing is that product. Nor a
 * sign-in page with the login left out, nor a file (`/rules.pdf`).
 */
import { emitEvent, emitStatusChange } from "../events.ts";
import { hostOf, measuredThisProd } from "../migrate/coverage.ts";
import { planRowOf } from "../migrate/page-score.ts";
import { addPlanPage, loadPlan, savePlan } from "../migrate/plan.ts";
import { decidePageKind } from "../migrate/routes.ts";
import { capabilitiesOff, offOwner } from "../scope/capabilities.ts";
import { inScope, resolveRoutesScope } from "../scope/routes.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { Issue } from "../types/schema.ts";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import type { Json } from "./page-loop-record.ts";

/** Production answered and the candidate said the page is not there. An error or a timeout is not a missing page. */
const gone = (i: Issue): boolean =>
  ((i.check === "nav-links-health" && i.severity === "high") ||
    (i.check === "footer-links-health" && i.severity === "critical")) &&
  /retornou HTTP (404|410)\b/.test(i.summary) &&
  !i.inconclusive &&
  !i.accepted;

/** Adds what the reports of `runIds` name; each report read goes into `seen`. Returns the paths added. */
export function addMissingPages(
  dir: string,
  output: string,
  runIds: string[],
  seen: Set<string>,
): string[] {
  const unread = [...new Set(runIds)].filter((id) => !seen.has(id));
  if (!unread.length) return [];
  // What is in scope cannot be told: nothing is added, and the reports are read again once it can.
  const routes = resolveRoutesScope(dir);
  if (routes.state === "invalid") return [];
  let noLogin: boolean;
  try {
    noLogin = !!offOwner(capabilitiesOff(dir), "flows", "login");
  } catch {
    return [];
  }
  const url = loadPlan(dir)?.url;
  const onProd = measuredThisProd(dir, hostOf(url ?? ""));
  const found = new Map<string, { run: string; page?: string }>();
  for (const { id, reportPath } of discoverRuns(dir, output)) {
    if (!unread.includes(id)) continue;
    const r = readJson<Json>(reportPath);
    if (!r) continue; // half written: read on the next call
    seen.add(id);
    if (!onProd(r) || !Array.isArray(r.issues)) continue;
    for (const i of r.issues as Issue[])
      if (i.waitsFor?.startsWith("/") && gone(i))
        found.set((i.waitsFor.split(/[?#]/)[0] ?? "").replace(/\/+$/, "") || "/", {
          run: id,
          page: i.page?.replace(/::.*$/, ""),
        });
  }
  if (!found.size) return [];
  const added = withWriteLock(dir, () => {
    const plan = loadPlan(dir);
    if (!plan) return [];
    const out: Array<{ path: string; run: string; page?: string }> = [];
    for (const [path, from] of found) {
      if (planRowOf(plan, path) || /\.[a-z0-9]{2,5}$/i.test(path)) continue;
      if (routes.state === "valid" && !inScope(path, routes.scope)) continue;
      const { kind, evidence } = decidePageKind(
        path,
        plan.discovery?.siteProfile ?? "commerce",
        plan.discovery?.profileEvidence ?? "plan has no recorded site profile",
      );
      if (kind === "pdp" && plan.pages.some((p) => p.kind === "pdp")) continue;
      if (kind === "auth" && noLogin) continue;
      const kindEvidence = `added by the hub: linked from ${from.page ?? "a page"}, 404 on the candidate in ${from.run}; ${evidence}`;
      if (addPlanPage(plan, { path, kind, kindEvidence }).added) out.push({ path, ...from });
    }
    if (out.length) savePlan(dir, plan);
    return out;
  });
  for (const a of added) {
    emitStatusChange(dir, { kind: "page", name: a.path, from: null, to: "pending" }, "run-loop");
    emitEvent(dir, "plan-page-added", { page: a.path, linkedFrom: a.page, runId: a.run });
  }
  return added.map((a) => a.path);
}
