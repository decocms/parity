import type { FetchLog } from "../storage/capture-store.ts";
import type { PageCapture, Run } from "../types/schema.ts";

/**
 * Did the candidate's own server answer 5xx during `parity run`? Read from what the run already
 * recorded: each page's requests, the checks' own requests (`fetch.json`), and the health recheck.
 * Pure. It matters because one such answer moves the score by several points, and the cause can be
 * the machine: `vite preview` answers 500 when its local connection to `workerd` fails.
 */

interface Recorded {
  /** The site's address; more origins come from where its pages landed (`www.`, for example). */
  url: string;
  pages: PageCapture[];
  fetches: FetchLog["entries"];
}

export interface ServerErrors {
  /** Answers of the candidate's server that were read. 0 = nothing is known about it. */
  answers: number;
  /** `GET /path (500)`, one per request, that production does not also answer with 5xx. */
  errors: string[];
}

/** Answers of the site's own origin. Status 0 is an aborted request or no answer, never an answer. */
function answersOf({ url, pages, fetches }: Recorded, landed: boolean) {
  const origins = [url, ...(landed ? pages.flatMap((p) => [p.url, p.finalUrl]) : [])];
  const own = new Set(origins.filter((u) => URL.canParse(u)).map((u) => new URL(u).origin));
  return [
    // A status belongs to the URL the redirects ended on, which can be another site.
    ...pages.map((p) => ({ method: "GET", url: p.finalUrl, status: p.status })),
    ...pages.flatMap((p) => p.network),
    ...fetches.map((f) => ({ ...f, url: f.finalUrl || f.url })),
  ].flatMap(({ method, url: raw, status }) => {
    const u = URL.canParse(raw) ? new URL(raw) : null;
    if (!u || !own.has(u.origin) || !status) return [];
    // ponytail: exact query, so a cache-buster hides that production fails too; normalize it if a
    // task hits that. Dropping the query would let one failing search excuse every other.
    return [{ request: `${method.toUpperCase()} ${u.pathname}${u.search}`, status }];
  });
}

export function serverErrors(
  // Not where the candidate's pages landed: a checkout flow ends on somebody else's server.
  cand: Recorded & { health?: Run["candHealth"] },
  prod: Recorded[],
): ServerErrors {
  const recheck = (cand.health?.evidence ?? []).map((e) => ({
    method: "GET",
    url: e.url,
    status: e.after.status,
  }));
  const seen = answersOf({ ...cand, fetches: [...cand.fetches, ...recheck] }, false);
  const alsoProd = new Set(
    prod
      .flatMap((p) => answersOf(p, true))
      .filter((a) => a.status >= 500)
      .map((a) => a.request),
  );
  const errors = new Set(
    seen
      .filter((a) => a.status >= 500 && !alsoProd.has(a.request))
      .map((a) => `${a.request} (${a.status})`),
  );
  return { answers: seen.length, errors: [...errors].slice(0, 20) };
}
