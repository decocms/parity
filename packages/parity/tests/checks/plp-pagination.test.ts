import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { looksLikePlpUrl, plpPagination } from "../../src/checks/plp-pagination.ts";
import type { FlowCapture, StepCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

function plpFlow(side: "prod" | "cand", steps: StepCapture[]): FlowCapture {
  return {
    flow: "plp",
    side,
    viewport: "mobile",
    pages: [],
    steps,
    totalDurationMs: 1000,
  };
}

function detectStep(side: "prod" | "cand", mode: string): StepCapture {
  return {
    step: 1,
    name: "detect-pagination-mode",
    side,
    viewport: "mobile",
    status: "ok",
    durationMs: 10,
    screenshotPath: "",
    detail: { mode },
  };
}

function verifyStep(
  side: "prod" | "cand",
  status: StepCapture["status"],
  mode: string,
): StepCapture {
  return {
    step: 3,
    name: "verify-pagination",
    side,
    viewport: "mobile",
    status,
    durationMs: 10,
    screenshotPath: "",
    detail: { mode },
  };
}

describe("plpPagination — interactive step data", () => {
  it("skips when no PLP URL discoverable and no step data", () => {
    return plpPagination(makeContext()).then((r) => {
      expect(r.status).toBe("skipped");
    });
  });

  it("critical when prod paginates (mode=page-link, verified ok) but cand has no pagination affordance (mode=none)", async () => {
    const prod = [detectStep("prod", "page-link"), verifyStep("prod", "ok", "page-link")];
    const cand = [detectStep("cand", "none"), verifyStep("cand", "skipped", "none")];
    const r = await plpPagination(
      makeContext({
        prodFlows: [plpFlow("prod", prod)],
        candFlows: [plpFlow("cand", cand)],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.severity === "critical")).toBe(true);
  });

  it("critical when prod paginates but cand's verify-pagination step failed", async () => {
    const prod = [detectStep("prod", "load-more"), verifyStep("prod", "ok", "load-more")];
    const cand = [detectStep("cand", "load-more"), verifyStep("cand", "failed", "load-more")];
    const r = await plpPagination(
      makeContext({
        prodFlows: [plpFlow("prod", prod)],
        candFlows: [plpFlow("cand", cand)],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues.some((i) => i.severity === "critical")).toBe(true);
  });

  it("medium + inconclusive when the pagination mode changed but both sides still verify ok", async () => {
    const prod = [detectStep("prod", "page-link"), verifyStep("prod", "ok", "page-link")];
    const cand = [
      detectStep("cand", "infinite-scroll"),
      verifyStep("cand", "ok", "infinite-scroll"),
    ];
    const r = await plpPagination(
      makeContext({
        prodFlows: [plpFlow("prod", prod)],
        candFlows: [plpFlow("cand", cand)],
      }),
    );
    const issue = r.issues.find((i) => i.id.includes("mode-changed"));
    expect(issue?.severity).toBe("medium");
    expect(issue?.inconclusive).toBe(true);
  });

  it("passes (no interactive issues) when both sides paginate the same way successfully", async () => {
    const prod = [detectStep("prod", "load-more"), verifyStep("prod", "ok", "load-more")];
    const cand = [detectStep("cand", "load-more"), verifyStep("cand", "ok", "load-more")];
    const r = await plpPagination(
      makeContext({
        prodFlows: [plpFlow("prod", prod)],
        candFlows: [plpFlow("cand", cand)],
      }),
    );
    expect(r.status).toBe("skipped"); // no URL to fetch, no interactive issues raised
    expect(r.issues.length).toBe(0);
  });
});

describe("plpPagination — fetch-based fallback (no step data)", () => {
  const PLP_URL = "https://example.com/categoria";

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        const page = u.searchParams.get("page") ?? "1";
        const products =
          page === "1"
            ? ["/produto-a/p", "/produto-b/p"]
            : page === "2"
              ? ["/produto-c/p", "/produto-d/p"]
              : ["/produto-e/p", "/produto-f/p"];
        const html = products.map((p) => `<a href="${p}">x</a>`).join("");
        return new Response(html, { status: 200 });
      }),
    );
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function pjFlow(side: "prod" | "cand", url: string): FlowCapture {
    return {
      flow: "purchase-journey",
      side,
      viewport: "mobile",
      pages: [],
      steps: [
        {
          step: 2,
          name: "navigate-plp",
          side,
          viewport: "mobile",
          status: "ok",
          durationMs: 10,
          screenshotPath: "",
          url,
        },
      ],
      totalDurationMs: 1000,
    };
  }

  it("passes when both sides paginate correctly (unchanged behavior, no step data present)", async () => {
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", PLP_URL)],
        candFlows: [pjFlow("cand", PLP_URL)],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues.length).toBe(0);
  });

  it("a client-rendered side (0 product links) is inconclusive, never 'working on both sides'", async () => {
    // Used to read `pass` + "PLP pagination working on both sides": prod's page 1/2/3 held no links,
    // so every `> 0` guard skipped and nothing was compared on that side.
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        if (new URL(url).hostname === "prod.example.com")
          return new Response('<div id="root"></div>', { status: 200 });
        const page = new URL(url).searchParams.get("page") ?? "1";
        return new Response(`<a href="/p-${page}/p">x</a><a href="/q-${page}/p">x</a>`, {
          status: 200,
        });
      }),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "https://prod.example.com/categoria")],
        candFlows: [pjFlow("cand", "https://cand.example.com/categoria")],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.summary).toContain("[prod] pagination not judged");
    const i = r.issues.find((x) => x.id === "plp-pagination:prod:unjudged");
    expect(i?.inconclusive).toBe(true);
    expect(i?.page).toBe("/categoria::mobile");
    expect(r.issues.some((x) => x.id.startsWith("plp-pagination:cand:"))).toBe(false);
  });

  it("flags critical when cand ignores ?page=N and prod paginates", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        const n = u.hostname === "prod.example.com" ? (u.searchParams.get("page") ?? "1") : "1";
        return new Response(`<a href="/a-${n}/p">x</a><a href="/b-${n}/p">x</a>`, { status: 200 });
      }),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "https://prod.example.com/categoria")],
        candFlows: [pjFlow("cand", "https://cand.example.com/categoria")],
      }),
    );
    expect(r.status).toBe("fail");
    expect(
      r.issues.some((i) => i.severity === "critical" && i.id === "plp-pagination:cand:page2-identical"),
    ).toBe(true);
  });

  it("both sides ignoring ?page=N is the site's behaviour: inconclusive, never a critical", async () => {
    // Was 4 of 8 criticals on a real run, every round, filed against a cand that matched prod.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`<a href="/a/p">x</a><a href="/b/p">x</a>`, { status: 200 })),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "https://prod.example.com/categoria")],
        candFlows: [pjFlow("cand", "https://cand.example.com/categoria")],
      }),
    );
    const identical = r.issues.filter((i) => i.id.includes("identical"));
    expect(identical.length).toBeGreaterThan(0);
    expect(identical.every((i) => i.inconclusive && i.severity === "low")).toBe(true);
    expect(r.status).toBe("skipped");
    expect(r.summary).not.toContain("working on both sides");
  });

  describe("a non-200 on ?page=N is judged against prod", () => {
    // page N answers `status(host, n)`; every answered page lists two products unique to it.
    const stub = (status: (host: string, n: string) => number) =>
      vi.stubGlobal(
        "fetch",
        vi.fn(async (url: string) => {
          const u = new URL(url);
          const n = u.searchParams.get("page") ?? "1";
          const code = status(u.hostname, n);
          return new Response(code === 200 ? `<a href="/a-${n}/p">x</a><a href="/b-${n}/p">x</a>` : "not found", { status: code });
        }),
      );
    const run = () =>
      plpPagination(
        makeContext({
          prodFlows: [pjFlow("prod", "https://prod.example.com/categoria")],
          candFlows: [pjFlow("cand", "https://cand.example.com/categoria")],
        }),
      );

    it("FALSE POSITIVE guard: the same 404 on both sides (a category with two pages) is a note, and the summary says so", async () => {
      stub((_h, n) => (n === "3" ? 404 : 200));
      const r = await run();
      expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
      const notes = r.issues.filter((i) => i.id.includes(":page3:status-404"));
      expect(notes).toHaveLength(2);
      expect(notes.every((i) => i.severity === "low" && i.summary.includes("prod does the same"))).toBe(true);
      expect(r.status).toBe("pass");
      expect(r.summary).toContain("prod does the same");
      expect(r.summary).not.toContain("working on both sides");
    });

    it("FALSE POSITIVE guard: a 404 on prod alone is about the reference, never a defect of the candidate", async () => {
      stub((h, n) => (h === "prod.example.com" && n === "3" ? 404 : 200));
      const r = await run();
      expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
      const prod = r.issues.find((i) => i.id === "plp-pagination:prod:page3:status-404");
      expect(prod).toMatchObject({ severity: "low", inconclusive: true });
      expect(prod?.summary).toContain("prod only");
    });

    it("a different non-200 on each side is not 'the same': prod 404 with a candidate 500 still fails, high", async () => {
      stub((h, n) => (n === "3" ? (h === "cand.example.com" ? 500 : 404) : 200));
      const r = await run();
      expect(r.status).toBe("fail");
      expect(r.issues.find((i) => i.id === "plp-pagination:cand:page3:status-500")).toMatchObject({ severity: "high" });
      expect(r.issues.find((i) => i.id === "plp-pagination:cand:page3:status-500")?.inconclusive).toBeUndefined();
    });

    it("EMPTY READ guard: page 2 served by neither side compared nothing: skipped, never a pass", async () => {
      stub((_h, n) => (n === "1" ? 200 : 404));
      const r = await run();
      expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
      expect(r.status).toBe("skipped");
      expect(r.summary).toContain("nothing compared");
    });

    it("page 2 failing differently on each side still fails on the candidate", async () => {
      stub((h, n) => (n === "1" ? 200 : h === "cand.example.com" ? 500 : 404));
      const r = await run();
      expect(r.status).toBe("fail");
      expect(r.issues.some((i) => i.id === "plp-pagination:cand:page2:status-500" && !i.inconclusive)).toBe(true);
    });

    it("a 404 on the candidate alone still fails, high", async () => {
      stub((h, n) => (h === "cand.example.com" && n === "3" ? 404 : 200));
      const r = await run();
      expect(r.status).toBe("fail");
      expect(r.issues.find((i) => i.id === "plp-pagination:cand:page3:status-404")).toMatchObject({ severity: "high" });
      expect(r.issues.find((i) => i.id === "plp-pagination:cand:page3:status-404")?.inconclusive).toBeUndefined();
    });
  });

  it("reads /produto/ products: a repeated page 2 is a finding, not silence", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async (u: string) =>
          new Response(
            u.includes("cand.")
              ? `<a href="/produto/a"></a><a href="/produto/b"></a>`
              : [1, 2]
                  .map(
                    (n) =>
                      `<a href="/produto/${n}${new URL(u).searchParams.get("page") ?? 1}"></a>`,
                  )
                  .join(""),
            { status: 200 },
          ),
      ),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "https://prod.example.com/shirts")],
        candFlows: [pjFlow("cand", "https://cand.example.com/shirts")],
      }),
    );
    expect(r.issues.filter((i) => !i.inconclusive).map((i) => i.id)).toEqual([
      "plp-pagination:cand:page2-identical",
      "plp-pagination:cand:page3-identical",
    ]);
  });

  it("FALSE POSITIVE: category menu and page links that repeat on every page are not products", async () => {
    const chrome = `<a href="/products"></a><a href="/produtos/camisas"></a><a href="/produtos/calcas"></a><a href="/shirts/p/2"></a><a href="/shirts/p/3"></a>`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(chrome, { status: 200 })),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "https://prod.example.com/shirts")],
        candFlows: [pjFlow("cand", "https://cand.example.com/shirts")],
      }),
    );
    expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
    expect(r.status).toBe("skipped");
    expect(r.summary).toContain(
      "2 link(s) such as /produtos/camisas may be products or categories",
    );
  });

  it("one product link on page 1 is a shelf on a content page, not a listing", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(`<a href="/ar-condicionado/p">x</a>`, { status: 200 })),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "https://prod.example.com/lookbook")],
        candFlows: [pjFlow("cand", "https://cand.example.com/lookbook")],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
    expect(r.summary).toContain("a shelf, not a paginated listing");
  });

  it("files the finding under the path::viewport page key, with the probed URL in details", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(`<a href="/produto-a/p">x</a><a href="/produto-b/p">x</a>`, { status: 200 }),
      ),
    );
    const r = await plpPagination(
      makeContext({
        prodFlows: [pjFlow("prod", "http://localhost:5173/blog?page=1")],
        candFlows: [pjFlow("cand", "http://localhost:5173/blog?page=1")],
      }),
    );
    const f = r.issues.find((i) => i.id.includes("page2-identical"));
    expect(f?.page).toBe("/blog::mobile");
    expect(f?.details).toContain("http://localhost:5173/blog?page=2");
    // No emitter may leak an absolute URL into Issue.page.
    expect(r.issues.every((i) => !/^https?:/.test(i.page ?? ""))).toBe(true);
  });
});

describe("plpPagination — fetch fallback gated off for load-more/infinite-scroll", () => {
  const PLP_URL = "https://example.com/categoria";

  function plpFlowWithPages(side: "prod" | "cand", steps: StepCapture[]): FlowCapture {
    return {
      flow: "plp",
      side,
      viewport: "mobile",
      pages: [
        {
          url: PLP_URL,
          finalUrl: PLP_URL,
          status: 200,
          viewport: "mobile",
          side,
          durationMs: 10,
          html: "",
          vitals: { lcp: null, cls: null, fcp: null, ttfb: null, inp: null },
          console: [],
          network: [],
          screenshotPath: "",
        },
      ],
      steps,
      totalDurationMs: 1000,
    };
  }

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("does not call fetch for a side whose interactive mode is load-more", async () => {
    const fetchSpy = vi.fn(async () => new Response("<html></html>", { status: 200 }));
    vi.stubGlobal("fetch", fetchSpy);
    const prod = [detectStep("prod", "load-more"), verifyStep("prod", "ok", "load-more")];
    const cand = [detectStep("cand", "load-more"), verifyStep("cand", "ok", "load-more")];
    await plpPagination(
      makeContext({
        prodFlows: [plpFlowWithPages("prod", prod)],
        candFlows: [plpFlowWithPages("cand", cand)],
      }),
    );
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("plpPagination — only ever probes a PLP (#478)", () => {
  const HOME = "https://example.com/";

  // Every URL returns the same two products: a `?page=N` probe against ANY
  // page here would "repeat" — so a critical can only come from probing.
  let fetchSpy: ReturnType<typeof vi.fn>;
  beforeEach(() => {
    fetchSpy = vi.fn(
      async () => new Response(`<a href="/produto-a/p">x</a><a href="/produto-b/p">x</a>`),
    );
    vi.stubGlobal("fetch", fetchSpy);
  });
  afterEach(() => vi.unstubAllGlobals());

  function journey(side: "prod" | "cand", navigatedTo?: string): FlowCapture {
    return {
      flow: "purchase-journey",
      side,
      viewport: "mobile",
      pages: [makePageCapture({ url: HOME, finalUrl: HOME, side })],
      steps: navigatedTo
        ? [
            {
              step: 2,
              name: "navigate-plp",
              side,
              viewport: "mobile",
              status: "ok",
              durationMs: 10,
              screenshotPath: "",
              url: navigatedTo,
            },
          ]
        : [],
      totalDurationMs: 1000,
    };
  }

  function probedPageUrls(): string[] {
    return fetchSpy.mock.calls.map((c) => String(c[0])).filter((u) => u.includes("page="));
  }

  it("skips with a reason when the only captured page is the home — never /?page=N", async () => {
    const home = (side: "prod" | "cand") => makePageCapture({ url: HOME, finalUrl: HOME, side });
    const r = await plpPagination(
      makeContext({
        prodFlows: [journey("prod")],
        candFlows: [journey("cand")],
        prodPages: [home("prod")],
        candPages: [home("cand")],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.summary).toMatch(/no PLP/);
    expect(r.issues).toHaveLength(0);
    expect(probedPageUrls()).toEqual([]);
  });

  it("does not take a journey step that landed on /login for a PLP", async () => {
    const r = await plpPagination(
      makeContext({
        prodFlows: [journey("prod", "https://example.com/login")],
        candFlows: [journey("cand", "https://example.com/login")],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(probedPageUrls()).toEqual([]);
  });

  it("trusts a deep navigate-plp URL (no depth cap)", async () => {
    const deep = "https://example.com/mini/infantil/camisetas";
    await plpPagination(
      makeContext({ prodFlows: [journey("prod", deep)], candFlows: [journey("cand", deep)] }),
    );
    expect(probedPageUrls().length).toBeGreaterThan(0);
    expect(probedPageUrls().every((u) => u.startsWith(`${deep}?`))).toBe(true);
  });

  it("FALSE POSITIVE: a listing found only on cand is asked of prod too, never judged alone", async () => {
    const home = (side: "prod" | "cand", url: string) => makePageCapture({ url, finalUrl: url, side });
    const list = `<a href="/produto-a/p">x</a><a href="/produto-b/p">x</a>`;
    fetchSpy.mockImplementation(async (u: string) => {
      const { hostname, pathname } = new URL(u);
      // Prod's home sends no links from the server; both listings ignore ?page=N.
      return new Response(pathname !== "/" ? list : hostname === "example.com" ? "" : `<a href="/ofertas">o</a>`);
    });
    const r = await plpPagination(
      makeContext({ prodPages: [home("prod", HOME)], candPages: [home("cand", "http://localhost:3000/")] }),
    );
    expect(probedPageUrls()).toContain("https://example.com/ofertas?page=2");
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.status).toBe("skipped");
  });

  it("probes an explicitly requested PLP pair when no flow reached one", async () => {
    const plp = (side: "prod" | "cand") =>
      makePageCapture({
        url: "https://example.com/feminino",
        finalUrl: "https://example.com/feminino",
        pairKey: "/feminino",
        side,
      });
    const r = await plpPagination(
      makeContext({
        prodFlows: [journey("prod")],
        candFlows: [journey("cand")],
        prodPages: [makePageCapture({ url: HOME, finalUrl: HOME }), plp("prod")],
        candPages: [plp("cand")],
      }),
    );
    expect(probedPageUrls().length).toBeGreaterThan(0);
    expect(probedPageUrls().every((u) => u.startsWith("https://example.com/feminino?"))).toBe(true);
    // The fixture repeats on BOTH sides: judged and reported, but as the site's behaviour, not a pass.
    expect(r.status).toBe("skipped");
    expect(r.issues.some((i) => i.id.endsWith("page2-identical"))).toBe(true);
  });
});

describe("looksLikePlpUrl", () => {
  it.each([
    "https://example.com/feminino",
    "https://example.com/feminino/vestidos",
    "https://example.com/collections/sale",
    "https://example.com/categoria/",
    // Deep PLPs — a depth cap rejected these (the #478 cand PLP is the first).
    "https://example.com/mini/infantil/camisetas",
    "https://example.com/c/feminino/vestidos",
    "https://example.com/colecao-x?productclusterids=12739",
    // Nuvemshop /<category>/<sub>
    "https://example.com/roupas/camisetas-basicas/",
  ])("accepts listing %s", (u) => expect(looksLikePlpUrl(u)).toBe(true));

  it.each([
    "https://example.com/",
    "https://example.com/?page=2",
    "https://example.com/login",
    "https://example.com/account/orders",
    "https://example.com/vestido-azul/p",
    "https://example.com/search?q=x",
    "not a url",
  ])("rejects non-PLP %s", (u) => expect(looksLikePlpUrl(u)).toBe(false));
});

describe("plpPagination: a requested PLP that already carries ?page=N", () => {
  // False-positive fixture: the listing paginates correctly (each page is a different set).
  // `--pages /category?page=2` hands the check a URL that is page 2 already; treating it as
  // "page 1" made page 1 identical to page 2 and filed a critical on a healthy site.
  const URL2 = "https://example.com/categoria?page=2";
  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const page = new URL(url).searchParams.get("page") ?? "1";
        const sets: Record<string, string[]> = {
          "1": ["/a/p", "/b/p"],
          "2": ["/c/p", "/d/p"],
          "3": ["/e/p", "/f/p"],
        };
        return new Response((sets[page] ?? []).map((p) => `<a href="${p}">x</a>`).join(""));
      }),
    );
  });
  afterEach(() => vi.unstubAllGlobals());

  const plpPage = (side: "prod" | "cand") => {
    const url = URL2.replace("://", `://${side}.`);
    return makePageCapture({ url, finalUrl: url, pairKey: "/categoria?page=2", side });
  };

  it("does not report page 2 identical to page 1", async () => {
    const r = await plpPagination(
      makeContext({ prodPages: [plpPage("prod")], candPages: [plpPage("cand")] }),
    );
    expect(r.issues.filter((i) => i.id.includes("identical"))).toEqual([]);
    expect(r.status).toBe("pass");
  });

  it("still reports it when the cand really ignores ?page=N", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        const u = new URL(url);
        const n = u.hostname.startsWith("prod") ? (u.searchParams.get("page") ?? "1") : "1";
        return new Response(`<a href="/a-${n}/p">x</a><a href="/b-${n}/p">x</a>`);
      }),
    );
    const r = await plpPagination(
      makeContext({ prodPages: [plpPage("prod")], candPages: [plpPage("cand")] }),
    );
    expect(r.issues.some((i) => i.id === "plp-pagination:cand:page2-identical")).toBe(true);
  });
});

describe("plpPagination on a content site", () => {
  it("never probes: a URL shaped like a listing on a blog is not one", async () => {
    const f = vi.fn(async () => new Response('<a href="/a/p">x</a>'));
    vi.stubGlobal("fetch", f);
    const page = (side: "prod" | "cand") =>
      makePageCapture({ url: `https://${side}.example.com/lookbook`, pairKey: "/lookbook", side });
    const ctx = makeContext({ prodPages: [page("prod")], candPages: [page("cand")] });
    ctx.rc.profile = "content";
    const r = await plpPagination(ctx);
    expect(r.status).toBe("skipped");
    expect(f).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });
});

describe("plpPagination: a side that was not read, and a listing that is missing", () => {
  const PROD = "https://prod.example.com/sale";
  const CAND = "https://cand.example.com/sale";
  const page = (side: "prod" | "cand", url: string) =>
    makePageCapture({ url, finalUrl: url, pairKey: "/sale", side });
  const ctx = () => makeContext({ prodPages: [page("prod", PROD)], candPages: [page("cand", CAND)] });
  /** Answers by side and page; `null` = the request fails, a number = that status, a string = that product set. */
  const serve = (answer: (side: "prod" | "cand", n: string) => string | number | null) => {
    const f = vi.fn(async (url: string) => {
      const u = new URL(url);
      const a = answer(u.hostname.startsWith("prod") ? "prod" : "cand", u.searchParams.get("page") ?? "1");
      if (a === null) throw new Error("fetch failed");
      return typeof a === "number"
        ? new Response("x", { status: a })
        : new Response(`<a href="/a-${a}/p">x</a><a href="/b-${a}/p">x</a>`);
    });
    vi.stubGlobal("fetch", f);
    return f;
  };
  afterEach(() => vi.unstubAllGlobals());
  const live = (r: { issues: { inconclusive?: boolean; id: string }[] }) =>
    r.issues.filter((i) => !i.inconclusive).map((i) => i.id);

  it.each([
    ["never answered", null],
    ["was blocked", 403],
    ["failed", 503],
  ])("FALSE POSITIVE: prod %s, cand repeats page 1 → inconclusive, never a critical nor a pass", async (_n, a) => {
    serve((side) => (side === "prod" ? a : "same"));
    const r = await plpPagination(ctx());
    expect(live(r)).toEqual([]);
    expect(r.issues.find((i) => i.id === "plp-pagination:cand:page2-identical")?.summary).toContain(
      "not judged: prod's page 1",
    );
    expect(r.status).toBe("skipped");
  });

  it("prod's page 2 alone unread: page 2 and 3 of cand have no reference", async () => {
    serve((side, n) => (side === "prod" ? (n === "2" ? null : n) : "same"));
    const r = await plpPagination(ctx());
    expect(live(r)).toEqual([]);
    expect(r.status).toBe("skipped");
  });

  it("prod read and paginating: the same candidate is still critical", async () => {
    serve((side, n) => (side === "prod" ? n : "same"));
    const r = await plpPagination(ctx());
    expect(live(r)).toContain("plp-pagination:cand:page2-identical");
    expect(r.status).toBe("fail");
  });

  it("a real 404 of prod's page 3 is an answer: cand repeating page 2 stays critical", async () => {
    serve((side, n) => (side === "prod" ? (n === "3" ? 404 : n) : "same"));
    expect(live(await plpPagination(ctx()))).toContain("plp-pagination:cand:page2-identical");
  });

  it("a 500 of the candidate needs no reference", async () => {
    serve((side, n) => (side === "prod" ? null : n === "2" ? 500 : n));
    expect(live(await plpPagination(ctx()))).toEqual(["plp-pagination:cand:page2:status-500"]);
  });

  it("the listing is 404 on cand: ONE high finding, and ?page=N is not asked", async () => {
    const f = serve((side, n) => (side === "prod" ? n : 404));
    const r = await plpPagination(ctx());
    expect(live(r)).toEqual(["plp-pagination:cand:page1:status-404"]);
    expect(r.issues.find((i) => i.id.includes("page1"))).toMatchObject({ severity: "high", page: "/sale::mobile" });
    expect(r.status).toBe("fail");
    expect(f.mock.calls.filter(([u]) => u.startsWith(CAND))).toHaveLength(1);
  });

  it("the listing is 404 on both sides: nothing compared", async () => {
    serve(() => 404);
    const r = await plpPagination(ctx());
    expect(live(r)).toEqual([]);
    expect(r.status).toBe("skipped");
  });

  describe("with nav-links-health, in one run", () => {
    const home = (side: "prod" | "cand", nav: string) =>
      makePageCapture({ url: `https://${side}.example.com/`, finalUrl: `https://${side}.example.com/`, side, html: `<nav>${nav}</nav>` });
    const run = (candNav: string) => {
      serve((side, n) => (side === "prod" ? n : 404));
      const c = ctx();
      c.prodPages.unshift(home("prod", '<a href="/sale/">Sale</a>'));
      c.candPages.unshift(home("cand", candNav));
      return runAllChecks(c, undefined, new Set(["nav-links-health", "plp-pagination"]));
    };
    const all = (rs: Awaited<ReturnType<typeof run>>) => rs.flatMap(live);

    it("the same dead link is counted once, and says where", async () => {
      const rs = await run('<a href="/sale/">Sale</a>');
      expect(all(rs)).toEqual(["nav:broken:/sale/"]);
      const plp = rs.find((r) => r.name === "plp-pagination");
      expect(plp?.status).toBe("skipped");
      expect(plp?.summary).toContain("counted once, as nav:broken:/sale/");
    });

    it("nav did not report it: it stays with plp-pagination", async () => {
      expect(all(await run(""))).toEqual(["plp-pagination:cand:page1:status-404"]);
    });
  });
});
