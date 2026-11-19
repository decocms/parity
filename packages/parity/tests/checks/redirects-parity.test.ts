import { describe, expect, it } from "vitest";
import { redirectsParity } from "../../src/checks/redirects-parity.ts";
import type { PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const PROD = "https://www.store.com";
const CAND = "https://store-tanstack.example.dev";

/** One captured request on one side: the URL asked for and where it landed. */
function hop(side: "prod" | "cand", requested: string, landed: string): PageCapture {
  const host = side === "prod" ? PROD : CAND;
  return makePageCapture({ side, url: `${host}${requested}`, finalUrl: `${host}${landed}` });
}

/** A capture whose navigation followed these hop statuses (the URLs only label them). */
function chained(c: PageCapture, statuses: number[]): PageCapture {
  return { ...c, redirectChain: statuses.map((status, i) => ({ url: `${c.url}#${i}`, status })) };
}

function run(prod: PageCapture[], cand: PageCapture[]) {
  return redirectsParity(makeContext({ prodPages: prod, candPages: cand }));
}

describe("redirectsParity", () => {
  describe("destination (existing behaviour, now covered)", () => {
    it("passes when both sides redirect to the same path, and says it compared one", () => {
      const r = run([hop("prod", "/sale-old", "/sale")], [hop("cand", "/sale-old", "/sale")]);
      expect(r.status).toBe("pass");
      expect(r.issues).toEqual([]);
      // The count is the floor: a pass that compared nothing must not look like this one.
      expect(r.summary).toMatch(/^1 redirect/);
    });

    it("false-positive fixture: a 302 on prod and a 307 on cand (deco v8) to the same path is clean", () => {
      // v7 answers a temporary rule 302, v8 answers 307: the same class, so only the landing path counts.
      const r = run(
        [chained(hop("prod", "/temp-old", "/temp"), [302])],
        [chained(hop("cand", "/temp-old", "/temp"), [307])],
      );
      expect(r.status).toBe("pass");
      expect(r.issues).toEqual([]);
      expect(r.summary).toMatch(/^1 redirect/);
    });

    it("fails when prod redirects and the candidate serves the old path itself", () => {
      const r = run([hop("prod", "/sale-old", "/sale")], [hop("cand", "/sale-old", "/sale-old")]);
      expect(r.status).toBe("fail");
      expect(r.issues).toHaveLength(1);
      expect(r.issues[0]?.id).toContain("redirect:not-preserved");
      expect(r.issues[0]?.severity).toBe("high");
    });

    it("warns, inconclusive, when both redirect but to different paths", () => {
      const r = run([hop("prod", "/sale-old", "/sale")], [hop("cand", "/sale-old", "/outlet")]);
      expect(r.status).toBe("warn");
      expect(r.issues[0]?.id).toContain("redirect:destination-diff");
      expect(r.issues[0]?.inconclusive).toBe(true);
    });

    it("ignores a host change alone (prod domain vs candidate domain)", () => {
      // Same path on both sides; only the host differs, which every migration has.
      const r = run([hop("prod", "/sale-old", "/sale")], [hop("cand", "/sale-old", "/sale")]);
      expect(r.issues.find((i) => i.id.includes("destination-diff"))).toBeUndefined();
    });
  });

  describe("nothing compared must not read as a pass", () => {
    it("is skipped when prod redirected none of the captured pages", () => {
      // Today this returns `pass` with "nada a validar" — a green result that compared nothing.
      const r = run([hop("prod", "/", "/")], [hop("cand", "/", "/")]);
      expect(r.status).toBe("skipped");
      expect(r.issues).toEqual([]);
    });

    it("is skipped with no prod baseline (single-site run)", () => {
      const r = run([], [hop("cand", "/sale-old", "/sale")]);
      expect(r.status).toBe("skipped");
    });
  });

  describe("query params carried through the redirect", () => {
    it("flags a param prod carries to the destination and the candidate drops", () => {
      const r = run(
        [hop("prod", "/sale-old?color=black", "/sale?color=black")],
        [hop("cand", "/sale-old?color=black", "/sale")],
      );
      const issue = r.issues.find((i) => i.id.includes("redirect:query-dropped"));
      expect(issue).toBeDefined();
      expect(issue?.summary).toContain("color");
      expect(r.status).not.toBe("pass");
    });

    it("names every dropped param, including campaign attribution", () => {
      const r = run(
        [
          hop(
            "prod",
            "/sale-old?utm_source=instagram&color=black",
            "/sale?utm_source=instagram&color=black",
          ),
        ],
        [hop("cand", "/sale-old?utm_source=instagram&color=black", "/sale?color=black")],
      );
      const issue = r.issues.find((i) => i.id.includes("redirect:query-dropped"));
      expect(issue?.summary).toContain("utm_source");
      expect(issue?.summary).not.toContain("color");
    });

    it("passes when both sides keep the params", () => {
      const r = run(
        [hop("prod", "/sale-old?color=black", "/sale?color=black")],
        [hop("cand", "/sale-old?color=black", "/sale?color=black")],
      );
      expect(r.status).toBe("pass");
      expect(r.issues).toEqual([]);
    });

    it("passes regardless of param order", () => {
      const r = run(
        [hop("prod", "/sale-old?a=1&b=2", "/sale?a=1&b=2")],
        [hop("cand", "/sale-old?a=1&b=2", "/sale?b=2&a=1")],
      );
      expect(r.issues.find((i) => i.id.includes("query-dropped"))).toBeUndefined();
    });

    // False-positive fixtures: the bug is the candidate LOSING what prod keeps.
    // Anything prod itself did not keep is not a migration regression.

    it("does not flag when prod also dropped the query", () => {
      const r = run(
        [hop("prod", "/sale-old?color=black", "/sale")],
        [hop("cand", "/sale-old?color=black", "/sale")],
      );
      expect(r.issues.find((i) => i.id.includes("query-dropped"))).toBeUndefined();
      expect(r.status).toBe("pass");
    });

    it("does not flag a param prod's redirect added on its own", () => {
      // Platforms append their own markers (VTEX adds params on the way through).
      // Only params that came from the requested URL are the shopper's.
      const r = run([hop("prod", "/sale-old", "/sale?sc=1")], [hop("cand", "/sale-old", "/sale")]);
      expect(r.issues.find((i) => i.id.includes("query-dropped"))).toBeUndefined();
    });

    it("does not check the query on pages that did not redirect", () => {
      // A non-redirecting page with a query is a listing filter, not a redirect —
      // other checks own that.
      const r = run(
        [hop("prod", "/sale?color=black", "/sale?color=black")],
        [hop("cand", "/sale?color=black", "/sale")],
      );
      expect(r.issues.find((i) => i.id.includes("query-dropped"))).toBeUndefined();
    });
  });

  describe("hop status", () => {
    const pair = (ps: number[], cs: number[]) =>
      run(
        [chained(hop("prod", "/old", "/new"), ps)],
        [chained(hop("cand", "/old", "/new"), cs)],
      );

    it("301 on prod and 302 on cand is a medium finding", () => {
      const r = pair([301], [302]);
      const issue = r.issues.find((i) => i.id.startsWith("redirect:status-class"));
      expect(issue?.severity).toBe("medium");
      expect(issue?.inconclusive).toBeUndefined();
    });

    it("301 vs 308 and 302 vs 307 are the same class, clean", () => {
      expect(pair([301], [308]).status).toBe("pass");
      expect(pair([302], [307]).status).toBe("pass");
    });

    it("302 on prod and 301 on cand is low and inconclusive", () => {
      const issue = pair([302], [301]).issues.find((i) => i.id.startsWith("redirect:status-class"));
      expect(issue?.severity).toBe("low");
      expect(issue?.inconclusive).toBe(true);
    });

    it("a side with no recorded chain is not judged on status", () => {
      const r = run(
        [chained(hop("prod", "/old", "/new"), [301])],
        [hop("cand", "/old", "/new")],
      );
      expect(r.status).toBe("pass");
    });

    it("flags extra hops on cand only when it takes more than prod", () => {
      expect(pair([301], [301, 301]).issues.map((i) => i.id)).toEqual([
        expect.stringContaining("redirect:extra-hops"),
      ]);
      expect(pair([301, 301], [301]).status).toBe("pass");
    });
  });

  describe("candidate redirects a path prod serves in place", () => {
    it("is an inconclusive medium note and counts as a comparison", () => {
      const r = run([hop("prod", "/p/legacy-1-2", "/p/legacy-1-2")], [hop("cand", "/p/legacy-1-2", "/p/legacy")]);
      expect(r.status).toBe("warn");
      expect(r.issues[0]?.id).toContain("redirect:cand-adds");
      expect(r.issues[0]?.inconclusive).toBe(true);
    });

    it("false-positive fixture: a trailing-slash difference is not a redirect", () => {
      const r = run([hop("prod", "/a/", "/a/")], [hop("cand", "/a/", "/a")]);
      expect(r.issues).toEqual([]);
      expect(r.status).toBe("skipped");
    });
  });
});
