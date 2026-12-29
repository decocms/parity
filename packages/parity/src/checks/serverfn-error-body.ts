import { type ErrorBodyHit, isInvokeLikePath } from "../engine/error-body.ts";
import type {
  CheckResult,
  FlowCapture,
  Issue,
  NetworkEntry,
  PageCapture,
} from "../types/schema.ts";
import type { CheckContext } from "./index.ts";

/**
 * A 2xx whose JSON body says error. deco's invoke endpoints answer a failed loader with HTTP 200
 * (`{"<key>":{"error":"Unknown handler: ..."}}`), so the status checks pass while the UI keeps its
 * fallback — e.g. a search panel that never leaves its static list. Capture records only a boolean
 * and a scrubbed message (see engine/error-body.ts).
 *
 * Comparative: an error on cand for a call key prod does not error on is `high`; both erroring is
 * a shared backend condition, not a migration defect. Prod with no network captured at all is
 * `inconclusive`. A cand with no invoke/loader/api call at all is `skipped`: no body was read, so
 * there is nothing to call clean. Single-site: `medium`. Findings share a `rootCause` per call key across pages.
 */
export function serverfnErrorBody(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];
  // Lives in the e2e module: with no flow captured there is nothing to judge, and "no errors"
  // over a run that never exercised the site would read as a pass.
  if (ctx.prodFlows.length === 0 && ctx.candFlows.length === 0) {
    return {
      name: "serverfn-error-body",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "nenhum flow foi capturado neste run",
      issues: [],
    };
  }
  const single = ctx.prodPages.length === 0 && ctx.prodFlows.length === 0;

  const cand = collect(ctx.candPages, ctx.candFlows);
  const prod = collect(ctx.prodPages, ctx.prodFlows);
  // Pages exist but none recorded a request: the side was not read, which is not "no errors".
  if (cand.calls === 0) {
    return {
      name: "serverfn-error-body",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "nothing compared: no invoke/loader/api call was observed on cand",
      issues: [],
    };
  }
  const prodUnread = !single && prod.requests === 0;

  for (const [key, message] of cand.errors) {
    if (!single && prod.errors.has(key)) continue;
    issues.push({
      id: `serverfn-error-body:${key}`,
      severity: single ? "medium" : "high",
      category: "network",
      check: "serverfn-error-body",
      summary: `A chamada \`${key}\` responde 2xx mas o corpo JSON é um erro em cand: "${message}"${single ? "" : " (prod não erra)"}`,
      details:
        "O status HTTP é 200, então nenhum check de status vê a falha; a UI costuma ficar no fallback estático.",
      rootCause: `serverfn-error-body:${key}`,
      ...(prodUnread ? { inconclusive: true } : {}),
    });
  }

  return {
    name: "serverfn-error-body",
    status: issues.some((i) => !i.inconclusive) ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${issues.length} chamada(s) com erro dentro de 2xx, em ${cand.calls} observada(s) — mode: ${single ? "single-site" : "comparative"}${prodUnread ? " (prod sem requests lidos: inconclusivo)" : ""}`,
    issues,
  };
}

function collect(
  pages: PageCapture[],
  flows: FlowCapture[],
): { errors: Map<string, string>; requests: number; calls: number } {
  const errors = new Map<string, string>();
  let requests = 0;
  let calls = 0;
  const allPages = [...pages, ...flows.flatMap((f) => f.pages ?? [])];
  for (const p of allPages) {
    for (const n of p.network ?? []) {
      requests++;
      if (n.bodyError || isReadableCall(n, p)) calls++;
      if (n.bodyError && !errors.has(n.invokeKey ?? n.url)) {
        errors.set(n.invokeKey ?? n.url, n.bodyError);
      }
    }
  }
  for (const f of flows) {
    for (const s of f.steps ?? []) {
      const hits = s.detail?.errorBodies;
      if (!Array.isArray(hits)) continue;
      requests++;
      const read = s.detail?.errorBodiesRead;
      calls += typeof read === "number" ? read : hits.length;
      for (const h of hits as ErrorBodyHit[]) {
        if (h?.key && !errors.has(h.key)) errors.set(h.key, h.message);
      }
    }
  }
  return { errors, requests, calls };
}

/**
 * Would capture have read this call's body? Mirrors the gate in `errorBodyOf`.
 * ponytail: the content type is not recorded, so a non-JSON call on such a path counts as read;
 * record the read on the NetworkEntry if that ever hides an empty run.
 */
function isReadableCall(n: NetworkEntry, page: PageCapture): boolean {
  if (n.resourceType !== "xhr" && n.resourceType !== "fetch") return false;
  if (n.status < 200 || n.status >= 300 || n.status === 204) return false;
  if (n.method !== "GET" && n.method !== "POST") return false;
  try {
    const u = new URL(n.url);
    return u.origin === new URL(page.finalUrl || page.url).origin && isInvokeLikePath(u.pathname);
  } catch {
    return false;
  }
}
