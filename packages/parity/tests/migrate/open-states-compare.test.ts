import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { OpenFacts, OpenLink } from "../../src/engine/open-states.ts";
import {
  compareExit,
  compareOpenStates,
  diffLinks,
  judgeOpening,
} from "../../src/migrate/open-states-compare.ts";
import type { RecordedOpenView } from "../../src/migrate/open-states.ts";
import { recordOpenStates } from "../../src/migrate/open-states.ts";
import { serveStore } from "../helpers/open-states-page.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const L = (href: string, text: string, level: 1 | 2 = 1): OpenLink => ({ href, text, level });
const FACTS: OpenFacts = {
  focusInside: false,
  escapeCloses: true,
  outsideCloses: null,
  focusOpens: null,
};
const box = { x: 0, y: 0, width: 300, height: 839 };
const view = (links: OpenLink[]): RecordedOpenView => ({
  status: "open",
  page: "/",
  panelPath: "html > body > div",
  box,
  html: "x",
  boxTree: null,
  text: "",
  links,
  images: [],
  levels: [],
  facts: FACTS,
  emptyWhenClosed: true,
});

describe("diffLinks", () => {
  it("says which links are missing, which are extra, where the order turns, and the levels", () => {
    const d = diffLinks(
      [L("/a", "A"), L("/b", "B"), L("/c", "C"), L("/c/1", "C1", 2)],
      [L("/b", "B"), L("/a", "A"), L("/d", "D")],
    );
    expect(d.missing).toEqual(["c → /c", "c1 → /c/1"]);
    expect(d.extra).toEqual(["d → /d"]);
    expect(d.outOfOrder).toEqual({ at: 0, prod: "a → /a", cand: "b → /b" });
    expect(d.levels).toEqual({ prod: [3, 1], cand: [3, 0] });
  });
});

describe("judgeOpening", () => {
  it("two drawers of the same box with other links differ (false-positive guard: the box alone calls them equal)", () => {
    const r = judgeOpening(
      { view: view([L("/roupas", "Roupas"), L("/calcados", "Calçados")]), tree: null },
      { box, links: [L("/ofertas", "Ofertas"), L("/blog", "Blog")], tree: null, facts: FACTS },
    );
    expect(r.verdict).toBe("differs");
    expect(r.differences.join("\n")).toContain("2 link(s) of production missing");
  });

  it("the same contents in the same box, closing the same way, are the same", () => {
    const links = [L("/roupas", "Roupas"), L("/calcados", "Calçados")];
    const r = judgeOpening(
      { view: view(links), tree: null },
      { box: { ...box, width: 302 }, links, tree: null, facts: FACTS },
    );
    expect(r).toMatchObject({ verdict: "same", differences: [] });
  });

  it("nothing in either panel is not the same: nothing was compared", () => {
    const r = judgeOpening(
      { view: view([]), tree: null },
      { box, links: [], tree: null, facts: FACTS },
    );
    expect(r.verdict).toBe("inconclusive");
  });

  it("how it closes is a fact compared", () => {
    const r = judgeOpening(
      { view: view([L("/a", "A")]), tree: null },
      { box, links: [L("/a", "A")], tree: null, facts: { ...FACTS, escapeCloses: false } },
    );
    expect(r.differences).toEqual(["Escape closes it: yes in production, no on the candidate"]);
  });
});

describe("compareOpenStates on local stores", () => {
  const tmp = makeTmpDir();
  let prod: Awaited<ReturnType<typeof serveStore>>;
  const cands: Array<Awaited<ReturnType<typeof serveStore>>> = [];
  beforeAll(async () => {
    prod = await serveStore();
    await recordOpenStates({
      recordingDir: tmp.path,
      prodUrl: prod.origin,
      viewports: ["mobile"],
      pages: [{ path: "/" }],
    });
  }, 90_000);
  afterAll(async () => {
    await prod?.close();
    for (const c of cands) await c.close();
    tmp.cleanup();
  });
  const cand = async (v: Parameters<typeof serveStore>[0]) => {
    const c = await serveStore(v);
    cands.push(c);
    return c.origin;
  };

  it("a port identical to production is the same", async () => {
    const r = await compareOpenStates({
      recordingDir: tmp.path,
      cand: await cand({}),
      ids: ["menu-abrir-menu"],
    });
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ verdict: "same", viewport: "mobile" });
    expect(compareExit(r)).toBe(0);
  }, 60_000);

  it("a menu that never opens on the candidate is inconclusive on the candidate's side, never the same", async () => {
    const r = await compareOpenStates({
      recordingDir: tmp.path,
      cand: await cand({ menuNeverOpens: true }),
      ids: ["menu-abrir-menu"],
    });
    expect(r.results).toHaveLength(1);
    expect(r.results[0]).toMatchObject({ verdict: "inconclusive", side: "cand" });
    expect(r.results[0]?.reason).toContain("does not open on the candidate");
    expect(compareExit(r)).toBe(2);
  }, 60_000);

  it("two drawers with the same box and other links differ, level by level", async () => {
    const r = await compareOpenStates({
      recordingDir: tmp.path,
      cand: await cand({
        menuLinks: [
          ["/ofertas", "Ofertas"],
          ["/blog", "Blog"],
          ["/lojas", "Lojas"],
        ],
        subLinks: [["/roupas/camisetas", "Camisetas"]],
      }),
      ids: ["menu-abrir-menu"],
    });
    expect(r.results).toHaveLength(1);
    const x = r.results[0];
    expect(x?.verdict).toBe("differs");
    expect(x?.links?.missing).toContain("roupas → /roupas");
    expect(x?.links?.missing).toContain("calças → /roupas/calcas");
    expect(x?.links?.extra).toContain("ofertas → /ofertas");
    expect(compareExit(r)).toBe(1);
  }, 60_000);

  it("an old recording compares nothing, and says so", async () => {
    const old = makeTmpDir();
    const r = await compareOpenStates({ recordingDir: old.path, cand: prod.origin });
    expect(r.results).toEqual([]);
    expect(r.nothing).toContain("not recorded");
    expect(compareExit(r)).toBe(2);
    old.cleanup();
  });
});
