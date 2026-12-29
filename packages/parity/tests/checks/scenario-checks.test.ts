import { describe, expect, it } from "vitest";
import { ALL_CHECKS_BY_NAME } from "../../src/checks/index.ts";
import { inappArrival } from "../../src/checks/inapp-arrival.ts";
import { MODULES } from "../../src/checks/modules.ts";
import { reducedMotionRespect } from "../../src/checks/reduced-motion-respect.ts";
import { returningVisit } from "../../src/checks/returning-visit.ts";
import { scenarioPageHealth } from "../../src/checks/scenario-page-health.ts";
import { slowNetworkUx } from "../../src/checks/slow-network-ux.ts";
import type { PageCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

type Over = Partial<PageCapture>;
/** One prod × cand pair under a scenario, at the same logical page. */
function pair(scenario: string, prod: Over = {}, cand: Over = {}): PageCapture[] {
  return [
    makePageCapture({ side: "prod", scenario, url: "https://www.example.com/p/x", finalUrl: "https://www.example.com/p/x", ...prod }),
    makePageCapture({ side: "cand", scenario, url: "https://cand.example.com/p/x", finalUrl: "https://cand.example.com/p/x", ...cand }),
  ];
}
const ctx = (scenarioPages?: PageCapture[]) => makeContext(scenarioPages ? { scenarioPages } : {});

const CHECKS = {
  "scenario-page-health": scenarioPageHealth,
  "inapp-arrival": inappArrival,
  "slow-network-ux": slowNetworkUx,
  "reduced-motion-respect": reducedMotionRespect,
  "returning-visit": returningVisit,
};

describe("scenarios module", () => {
  it("registers the five checks, all in the scenarios module", () => {
    const names = Object.keys(CHECKS);
    expect(names.length).toBe(5);
    expect(MODULES.scenarios.checks.sort()).toEqual([...names].sort());
    for (const n of names) expect(ALL_CHECKS_BY_NAME[n], n).toBe(CHECKS[n as keyof typeof CHECKS]);
  });

  it("never passes a run with no scenario: every check says nothing was compared", async () => {
    for (const [name, check] of Object.entries(CHECKS)) {
      const r = await check(ctx());
      expect(r.status, name).toBe("skipped");
      expect(r.summary, name).toMatch(/nothing compared/);
    }
  });

  it("requested but never captured is a warn naming the scenario, not 'not requested' (seen on a real store)", async () => {
    // returning was asked for; every prod capture timed out, so only cand captures exist.
    const onlyCand = pair("returning").filter((p) => p.side === "cand");
    const c = { ...makeContext({ scenarioPages: onlyCand }), scenarioRequested: ["returning", "slow-3g"] };
    const r = await returningVisit(c);
    expect(r.status).toBe("warn");
    expect(r.summary).toMatch(/returning requested, but no prod × cand pair/);
    // A scenario this check is not about is still a plain skip.
    const r2 = await inappArrival(c);
    expect(r2.status).toBe("skipped");
    // Every capture failed on both sides: page-health names what was asked.
    const none = { ...makeContext({ scenarioPages: [] }), scenarioRequested: ["slow-3g"] };
    expect(scenarioPageHealth(none).status).toBe("warn");
  });

  it("keeps scenario captures away from the base checks' pages", () => {
    const c = ctx(pair("slow-3g"));
    expect(c.prodPages).toEqual([]);
    expect(c.candPages).toEqual([]);
  });

  it("a run whose every pair is unreadable is a warn that says so, not a pass", () => {
    const r = scenarioPageHealth(ctx(pair("slow-3g", {}, { status: 0 })));
    expect(r.status).toBe("warn");
    expect(r.summary).toMatch(/nothing compared/);
  });
});

describe("scenario-page-health", () => {
  it("flags cand failing where prod answers under the same scenario", () => {
    const r = scenarioPageHealth(ctx(pair("slow-3g", { status: 200 }, { status: 503 })));
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.id).toMatch(/status:slow-3g/);
  });

  it("false positive: both sides failing on 3G is the network, not the migration (inconclusive)", () => {
    const r = scenarioPageHealth(ctx(pair("slow-3g", { status: 504 }, { status: 504 })));
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.status).toBe("pass");
  });

  it("flags offline errors only cand throws; ignores ones prod throws too", () => {
    const flagged = scenarioPageHealth(
      ctx(pair("offline-after-load", { scenarioProbe: { offlineErrors: [] } }, { scenarioProbe: { offlineErrors: ["TypeError: Failed to fetch"] } })),
    );
    expect(flagged.issues.map((i) => i.id)).toEqual([expect.stringMatching(/offline-errors/)]);
    const both = scenarioPageHealth(
      ctx(pair("offline-after-load", { scenarioProbe: { offlineErrors: ["x"] } }, { scenarioProbe: { offlineErrors: ["y"] } })),
    );
    expect(both.issues).toEqual([]);
  });

  it("never pairs a scenario capture with a different scenario", () => {
    const pages = [...pair("slow-3g", { status: 200 }, {}).slice(0, 1), ...pair("low-power", {}, { status: 503 }).slice(1)];
    const r = scenarioPageHealth(ctx(pages));
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("warn");
  });
});

describe("inapp-arrival", () => {
  const probe = (requestedUrl: string, dropped: string[]) => ({
    scenarioProbe: { requestedUrl, keptParams: [], droppedParams: dropped },
  });

  it("flags cand landing on another path when prod stays", () => {
    const r = inappArrival(
      ctx(
        pair(
          "inapp-instagram",
          probe("https://www.example.com/p/x?utm_source=instagram", []),
          { ...probe("https://cand.example.com/p/x?utm_source=instagram", []), finalUrl: "https://cand.example.com/" },
        ),
      ),
    );
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.id).toMatch(/landed-elsewhere/);
  });

  it("flags params cand drops and prod keeps", () => {
    const r = inappArrival(
      ctx(pair("inapp-facebook", probe("https://www.example.com/p/x?fbclid=parity", []), probe("https://cand.example.com/p/x?fbclid=parity", ["fbclid"]))),
    );
    expect(r.issues.map((i) => i.id)).toEqual([expect.stringMatching(/params-dropped/)]);
  });

  it("false positive: a param BOTH sides drop is the site's choice, not a regression", () => {
    const r = inappArrival(
      ctx(pair("inapp-facebook", probe("https://www.example.com/p/x?fbclid=parity", ["fbclid"]), probe("https://cand.example.com/p/x?fbclid=parity", ["fbclid"]))),
    );
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("is skipped, not passed, when no in-app scenario ran", () => {
    expect(inappArrival(ctx(pair("slow-3g"))).status).toBe("skipped");
  });
});

describe("slow-network-ux", () => {
  const v = (lcp: number | null, cls: number | null = 0) => ({ vitals: { lcp, cls, fcp: null, ttfb: null, inp: null } });

  it("flags a much later LCP than prod's on the same link", () => {
    const r = slowNetworkUx(ctx(pair("slow-3g", v(3000), v(6500))));
    expect(r.issues.map((i) => i.id)).toEqual([expect.stringMatching(/lcp:slow-3g/)]);
  });

  it("false positive: both slow on 3G by a similar amount is the network", () => {
    const r = slowNetworkUx(ctx(pair("slow-3g", v(6000), v(6800))));
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("does not judge a side with no LCP reading", () => {
    const r = slowNetworkUx(ctx(pair("slow-3g", v(null), v(9000))));
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("warn");
  });

  it("marks a local dev candidate's timing inconclusive", () => {
    const r = slowNetworkUx(
      ctx(pair("slow-3g", v(3000), { ...v(9000), url: "http://localhost:8000/p/x", finalUrl: "http://localhost:8000/p/x" })),
    );
    expect(r.issues[0]?.inconclusive).toBe(true);
  });
});

describe("reduced-motion-respect", () => {
  const m = (infinite: number) => ({ scenarioProbe: { motion: { running: infinite, infinite, samples: ["div.marquee"] } } });

  it("flags looping animations cand keeps under reduced motion while prod stops them", () => {
    const r = reducedMotionRespect(ctx(pair("low-power", m(0), m(2))));
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.category).toBe("a11y");
  });

  it("false positive: a loop BOTH sides keep is the design", () => {
    const r = reducedMotionRespect(ctx(pair("low-power", m(1), m(3))));
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });
});

describe("returning-visit", () => {
  const s = (firstVisit: string[], returning: string[]) => ({ scenarioProbe: { storage: { firstVisit, returning } } });

  it("flags cand losing keys it wrote itself while prod keeps its own", () => {
    const r = returningVisit(ctx(pair("returning", s(["cookie:cart"], ["cookie:cart"]), s(["cookie:sid", "local:cep"], ["cookie:sid"]))));
    expect(r.issues[0]?.details).toBe("local:cep");
  });

  it("false positive: the two stacks naming their cookies differently is not a loss", () => {
    const r = returningVisit(ctx(pair("returning", s(["cookie:VtexSession"], ["cookie:VtexSession"]), s(["cookie:deco_cart"], ["cookie:deco_cart"]))));
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("does not judge a cand that stored nothing on the first visit", () => {
    const r = returningVisit(ctx(pair("returning", s(["cookie:a"], ["cookie:a"]), s([], []))));
    expect(r.status).toBe("warn");
  });
});
