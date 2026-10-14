import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { captureKey } from "../../src/checks/lib/pairing.ts";
import {
  evaluateFailOnGate,
  formatPagePairTable,
  measurePagePairs,
  measuredSameTarget,
  parsePagePair,
  resolveExplicitPages,
  verdictForPagePairs,
} from "../../src/commands/run.ts";
import { type PageCapture, Run } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeRun } from "../helpers/make-run.ts";

/**
 * Explicit prod->cand page pairs.
 *
 * A partially-migrated storefront usually has NO path parity: the reference PDP
 * on prod is a product the candidate hasn't ported yet, so `/encimera-gc60/p`
 * has to be compared against `/ar-condicionado-12k/p`. Before pairs, every
 * check that calls `pairCaptures` keyed off the URL pathname, so those two
 * captures landed in different buckets and were reported as two orphans — no
 * comparison at all, exactly on the pages that matter most during a migration.
 */
describe("parsePagePair", () => {
  it("uses the same path for both sides when there is no arrow", () => {
    expect(parsePagePair("/checkout")).toEqual({ prod: "/checkout", cand: "/checkout" });
  });

  it("prepends the missing leading slash on both sides", () => {
    expect(parsePagePair("account")).toEqual({ prod: "/account", cand: "/account" });
    expect(parsePagePair("a->b")).toEqual({ prod: "/a", cand: "/b" });
  });

  it("splits an arrow entry into distinct prod and cand paths", () => {
    expect(parsePagePair("/encimera-gc60/p->/ar-condicionado-12k/p")).toEqual({
      prod: "/encimera-gc60/p",
      cand: "/ar-condicionado-12k/p",
    });
  });

  it("tolerates whitespace around the arrow", () => {
    expect(parsePagePair("  /a  ->  /b  ")).toEqual({ prod: "/a", cand: "/b" });
  });

  it("keeps query strings intact on each side", () => {
    expect(parsePagePair("/search?q=fogao->/s?term=fogao")).toEqual({
      prod: "/search?q=fogao",
      cand: "/s?term=fogao",
    });
  });
});

function capture(url: string, pairKey?: string): PageCapture {
  return {
    url,
    finalUrl: url,
    status: 200,
    viewport: "mobile",
    side: "prod",
    durationMs: 1,
    html: "",
    vitals: { lcp: null, cls: null, fcp: null, ttfb: null, inp: null },
    console: [],
    network: [],
    screenshotPath: "",
    pairKey,
  };
}

describe("captureKey with an explicit pairKey", () => {
  it("falls back to the URL pathname when no pairKey is set", () => {
    expect(captureKey(capture("https://prod.example.com/encimera-gc60/p"))).toBe(
      "/encimera-gc60/p::mobile",
    );
  });

  it("makes two different paths pair when both carry the same pairKey", () => {
    const prod = capture("https://prod.example.com/encimera-gc60/p", "/encimera-gc60/p");
    const cand = capture("https://cand.example.com/ar-condicionado-12k/p", "/encimera-gc60/p");
    expect(captureKey(prod)).toBe(captureKey(cand));
  });

  it("still separates captures of the same pair across viewports", () => {
    const mobile = capture("https://prod.example.com/a", "/a");
    const desktop = { ...capture("https://cand.example.com/b", "/a"), viewport: "desktop" as const };
    expect(captureKey(mobile)).not.toBe(captureKey(desktop));
  });
});

describe("resolveExplicitPages", () => {
  const file = (body: string) => {
    const dir = mkdtempSync(join(tmpdir(), "parity-pages-"));
    const p = join(dir, "pages.txt");
    writeFileSync(p, body);
    return p;
  };

  it("--pages-file mixes plain and prod->cand lines, skipping blanks and comments", () => {
    const pairs = resolveExplicitPages(file("# home\n/\n\n/p/shoe -> /produto/shoe\ncategoria\n"), undefined);
    expect(pairs).toEqual([
      { prod: "/", cand: "/" },
      { prod: "/p/shoe", cand: "/produto/shoe" },
      { prod: "/categoria", cand: "/categoria" },
    ]);
  });

  it("the file wins when both --pages-file and --pages are given", () => {
    const pairs = resolveExplicitPages(file("/from-file\n"), "/from-list");
    expect(pairs).toEqual([{ prod: "/from-file", cand: "/from-file" }]);
  });

  it("neither given: null, so discovery samples the sitemap", () => {
    expect(resolveExplicitPages(undefined, undefined)).toBeNull();
  });
});

/**
 * #480: a PLP baseline asked for PLP pairs and silently measured the home and
 * `/?page=N`. The run must notice when what it measured is not what was asked.
 */
describe("measuredSameTarget", () => {
  it.each([
    ["trailing slash", "https://a.com/feminino", "https://a.com/feminino/"],
    ["http → https", "http://a.com/feminino", "https://a.com/feminino"],
    ["apex → www", "https://a.com/feminino", "https://www.a.com/feminino"],
    ["query order", "https://a.com/s?q=x&page=2", "https://a.com/s?page=2&q=x"],
    ["param added by redirect", "https://a.com/feminino", "https://a.com/feminino?sc=1"],
    ["percent-encoding", "https://a.com/cal%C3%A7as", "https://a.com/calças"],
  ])("same page: %s", (_, req, got) => expect(measuredSameTarget(req, got)).toBe(true));

  it.each([
    ["PLP landed on home", "https://a.com/feminino", "https://a.com/"],
    ["home ?page probe instead of PLP", "https://a.com/feminino", "https://a.com/?page=2"],
    ["requested param dropped", "https://a.com/feminino?page=2", "https://a.com/feminino"],
    ["redirected to login", "https://a.com/account", "https://a.com/login"],
    ["unparseable", "https://a.com/x", "not a url"],
  ])("different page: %s", (_, req, got) => expect(measuredSameTarget(req, got)).toBe(false));
});

describe("measurePagePairs", () => {
  const bases = { prod: "https://prod.com", cand: "https://cand.com" };
  const cap = (side: "prod" | "cand", pairKey: string, finalUrl: string): PageCapture =>
    makePageCapture({ side, pairKey, url: finalUrl, finalUrl, viewport: "mobile" });

  it("matches when each side landed on its requested path (incl. a pinned pair and a slash redirect)", () => {
    const rows = measurePagePairs(
      [
        { prod: "/feminino", cand: "/feminino" },
        { prod: "/a/p", cand: "/b/p" },
      ],
      ["mobile"],
      bases,
      [
        cap("prod", "/feminino", "https://www.prod.com/feminino/"),
        cap("cand", "/feminino", "https://cand.com/feminino"),
        cap("prod", "/a/p", "https://prod.com/a/p"),
        cap("cand", "/a/p", "https://cand.com/b/p"),
      ],
    );
    expect(rows).toHaveLength(2);
    expect(rows.every((r) => r.match)).toBe(true);
  });

  it("flags a pair that was never captured, and one that redirected elsewhere", () => {
    const rows = measurePagePairs(
      [
        { prod: "/feminino", cand: "/feminino" },
        { prod: "/masculino", cand: "/masculino" },
      ],
      ["mobile"],
      bases,
      [
        // Flow captures without pairKey are not the requested pages.
        makePageCapture({ side: "prod", url: "https://prod.com/", finalUrl: "https://prod.com/" }),
        cap("prod", "/masculino", "https://prod.com/masculino"),
        cap("cand", "/masculino", "https://cand.com/"),
      ],
    );
    expect(rows.map((r) => r.match)).toEqual([false, false]);
    expect(rows[0]!.measured).toEqual({ prod: null, cand: null });
    expect(rows[1]!.measured.cand).toBe("https://cand.com/");
    const table = formatPagePairTable(rows);
    expect(table).toContain("(not measured)");
    expect(table).toContain("✖ [mobile] /masculino");
  });

  it("a mismatch makes the run inconclusive (score 0, exit 1 via the fail-on gate); a match leaves it alone", () => {
    const pass = makeRun({ verdict: { ...makeRun().verdict, status: "pass", score: 96 } }).verdict;
    const missed = measurePagePairs([{ prod: "/feminino", cand: "/feminino" }], ["mobile"], bases, [
      cap("prod", "/feminino", "https://prod.com/"),
      cap("cand", "/feminino", "https://cand.com/feminino"),
    ]);
    const verdict = verdictForPagePairs(pass, missed);
    expect(verdict).toMatchObject({ status: "inconclusive", score: 0 });
    // Acceptances (#481) don't rescue it, and no raw number survives for unmeasured pages.
    const accepted = verdictForPagePairs({ ...pass, rawScore: 81 }, missed);
    expect(accepted.status).toBe("inconclusive");
    expect(accepted.rawScore).toBeUndefined();
    // What lands in report.json survives the schema and still says inconclusive.
    const run = Run.parse(makeRun({ verdict, pagePairs: missed }));
    expect(run.verdict.status).toBe("inconclusive");
    expect(evaluateFailOnGate([], ["critical"], run.verdict.status).exitCode).toBe(1);

    const ok = measurePagePairs([{ prod: "/feminino", cand: "/feminino" }], ["mobile"], bases, [
      cap("prod", "/feminino", "https://prod.com/feminino/"),
      cap("cand", "/feminino", "https://cand.com/feminino"),
    ]);
    expect(verdictForPagePairs(pass, ok)).toBe(pass);
    expect(verdictForPagePairs(pass, undefined)).toBe(pass);
  });

  it("checks every viewport separately", () => {
    const rows = measurePagePairs([{ prod: "/x", cand: "/x" }], ["mobile", "desktop"], bases, [
      cap("prod", "/x", "https://prod.com/x"),
      cap("cand", "/x", "https://cand.com/x"),
    ]);
    expect(rows.map((r) => [r.viewport, r.match])).toEqual([
      ["mobile", true],
      ["desktop", false],
    ]);
  });
});
