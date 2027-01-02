import { afterEach, describe, expect, it } from "vitest";
import { plpSorting } from "../../src/checks/plp-sorting.ts";
import type { FlowCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

function htmlWithProducts(order: string[]): string {
  return `<html><body>${order.map((p) => `<a href="${p}">x</a>`).join("")}</body></html>`;
}

function plpFlow(side: "prod" | "cand", url: string): FlowCapture {
  return {
    flow: "purchase-journey",
    side,
    viewport: "mobile",
    pages: [],
    totalDurationMs: 100,
    steps: [
      {
        step: 2,
        name: "navigate-plp",
        side,
        viewport: "mobile",
        status: "ok",
        durationMs: 100,
        screenshotPath: "",
        url,
      },
    ],
  };
}

describe("plpSorting", () => {
  let restore: () => void = () => undefined;
  afterEach(() => restore());

  it("skipped when no PLP is resolvable", async () => {
    const r = await plpSorting(makeContext());
    expect(r.status).toBe("skipped");
  });

  it("skipped + inconclusive (never pass) when neither side's PLP is fetchable", async () => {
    // This test used to assert `pass` on exactly this read: nothing was fetched, so nothing was compared.
    ({ restore } = mockFetch(() => ({ status: 500, body: "" })));
    const r = await plpSorting(
      makeContext({
        prodFlows: [plpFlow("prod", "https://prod.com/categoria")],
        candFlows: [plpFlow("cand", "https://cand.com/categoria")],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.compared).toBe(0);
    expect(r.inconclusive).toBe(1);
    expect(r.issues.map((i) => i.id).sort()).toEqual([
      "plp-sorting:cand:unjudged",
      "plp-sorting:prod:unjudged",
    ]);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
  });

  it("a listing found only in --pages (no plp/purchase-journey flow requested) that cannot be read is out of scope: skipped without counts", async () => {
    ({ restore } = mockFetch(() => ({ status: 500, body: "" })));
    const pair = (side: "prod" | "cand", host: string) =>
      makePageCapture({
        side,
        url: `https://${host}/categoria`,
        finalUrl: `https://${host}/categoria`,
        pairKey: "/categoria|mobile",
      });
    const r = await plpSorting(
      makeContext({ prodPages: [pair("prod", "prod.com")], candPages: [pair("cand", "cand.com")] }),
    );
    expect(r.status).toBe("skipped");
    expect(r.compared).toBeUndefined();
  });

  it("flags divergence when prod's sort changes order but cand's doesn't", async () => {
    ({ restore } = mockFetch((url) => {
      const u = new URL(url);
      const isSorted = u.searchParams.has("sort") || u.searchParams.has("orderBy");
      if (u.hostname === "prod.com") {
        return {
          status: 200,
          body: isSorted
            ? htmlWithProducts(["/c/p", "/b/p", "/a/p"])
            : htmlWithProducts(["/a/p", "/b/p", "/c/p"]),
        };
      }
      // cand: sorting is a no-op — same order regardless of query params.
      return { status: 200, body: htmlWithProducts(["/a/p", "/b/p", "/c/p"]) };
    }));
    const r = await plpSorting(
      makeContext({
        prodFlows: [plpFlow("prod", "https://prod.com/categoria")],
        candFlows: [plpFlow("cand", "https://cand.com/categoria")],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues.some((i) => i.id === "plp-sorting:divergence")).toBe(true);
    expect(r.issues[0]?.severity).toBe("medium");
  });

  it("pass when both sides apply sort consistently", async () => {
    ({ restore } = mockFetch((url) => {
      const u = new URL(url);
      const isSorted = u.searchParams.has("sort") || u.searchParams.has("orderBy");
      return {
        status: 200,
        body: isSorted
          ? htmlWithProducts(["/c/p", "/b/p", "/a/p"])
          : htmlWithProducts(["/a/p", "/b/p", "/c/p"]),
      };
    }));
    const r = await plpSorting(
      makeContext({
        prodFlows: [plpFlow("prod", "https://prod.com/categoria")],
        candFlows: [plpFlow("cand", "https://cand.com/categoria")],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues.length).toBe(0);
  });

  // prod: client-rendered listing, no product links in the server HTML (the real-pair shape).
  const clientRendered = '<html><body><div id="root"></div></body></html>';
  const order = (...p: string[]) => htmlWithProducts(p.map((x) => `/${x}/p`));
  const isSorted = (url: string) => {
    const u = new URL(url);
    return ["sort", "orderBy"].some((k) => u.searchParams.has(k));
  };
  const run = () =>
    plpSorting(
      makeContext({
        prodFlows: [plpFlow("prod", "https://prod.com/categoria")],
        candFlows: [plpFlow("cand", "https://cand.com/categoria")],
      }),
    );

  it("prod client-rendered + cand that sorts -> inconclusive, naming prod and why", async () => {
    ({ restore } = mockFetch((url) =>
      new URL(url).hostname === "prod.com"
        ? { status: 200, body: clientRendered }
        : { status: 200, body: isSorted(url) ? order("c", "b", "a") : order("a", "b", "c") },
    ));
    const r = await run();
    expect(r.status).toBe("skipped");
    expect(r.compared).toBe(0);
    const [i] = r.issues;
    expect(r.issues).toHaveLength(1);
    expect(i?.id).toBe("plp-sorting:prod:unjudged");
    expect(i?.inconclusive).toBe(true);
    expect(i?.summary).toContain("[prod]");
    expect(i?.summary).toContain("no product links in the fetched HTML");
    expect(r.data?.prod_sort_applied).toBeNull();
    expect(r.data?.cand_sort_applied).toBe(true);
  });

  it("FALSE POSITIVE: prod client-rendered + cand that ignores options we guessed -> reported, never live", async () => {
    ({ restore } = mockFetch((url) =>
      new URL(url).hostname === "prod.com"
        ? { status: 200, body: clientRendered }
        : { status: 200, body: order("a", "b", "c") },
    ));
    const r = await run();
    expect(r.status).toBe("skipped");
    const f = r.issues.find((i) => i.id === "plp-sorting:cand-no-reorder");
    expect(f).toMatchObject({ severity: "low", inconclusive: true });
    expect(f?.summary).toContain("same order for every sort option");
    expect(f?.summary).toContain("prod could not be judged");
    expect(r.issues.some((i) => i.id === "plp-sorting:prod:unjudged" && i.inconclusive)).toBe(true);
    expect(r.data?.cand_sort_applied).toBe(false);
  });

  it("medium when the ignored options came from the candidate's own sort control, tried first", async () => {
    const control = `<select name="sort"><option value="">Relevance</option><option value="price:desc">Price</option></select>`;
    const mock = mockFetch((url) =>
      new URL(url).hostname === "prod.com"
        ? { status: 200, body: clientRendered }
        : { status: 200, body: order("a", "b", "c") + control },
    );
    restore = mock.restore;
    const r = await run();
    const f = r.issues.find((i) => i.id === "plp-sorting:cand-no-reorder");
    expect(f?.severity).toBe("medium");
    expect(f?.inconclusive).toBeUndefined();
    const candCalls = mock.calls.filter((u) => u.includes("cand.com"));
    expect(candCalls[1]).toContain("sort=price%3Adesc");
    // Bounded: base + at most 4 variants per side, and prod stops after its base.
    expect(candCalls.length).toBeLessThanOrEqual(5);
    expect(mock.calls.filter((u) => u.includes("prod.com"))).toHaveLength(1);
  });

  it("both sort the same way -> pass, compared 1/1", async () => {
    ({ restore } = mockFetch((url) => ({
      status: 200,
      body: isSorted(url) ? order("c", "b", "a") : order("a", "b", "c"),
    })));
    const r = await run();
    expect(r.status).toBe("pass");
    expect(r.compared).toBe(1);
    expect(r.passed).toBe(1);
  });

  it("both ignore sort -> pass with no divergence finding, and the summary says why", async () => {
    ({ restore } = mockFetch(() => ({ status: 200, body: order("a", "b", "c") })));
    const r = await run();
    expect(r.status).toBe("pass");
    expect(r.issues).toEqual([]);
    expect(r.summary).toContain("neither side reorders");
    expect(r.data?.prod_sort_applied).toBe(false);
    expect(r.data?.cand_sort_applied).toBe(false);
  });

  it("a listing that appends batches on scroll is not read as sorted (same prefix, more items)", async () => {
    ({ restore } = mockFetch((url) => ({
      status: 200,
      body: isSorted(url) ? order("a", "b", "c", "d", "e") : order("a", "b", "c"),
    })));
    const r = await run();
    expect(r.data?.prod_sort_applied).toBe(false);
    expect(r.data?.cand_sort_applied).toBe(false);
    expect(r.status).toBe("pass");
  });

  it("an unstable order (differs between identical requests) is unjudgeable, not 'sorts'", async () => {
    let n = 0;
    ({ restore } = mockFetch((url) => {
      if (new URL(url).hostname === "prod.com") return { status: 200, body: clientRendered };
      n++;
      return {
        status: 200,
        body: [order("a", "b", "c"), order("c", "a", "b"), order("b", "c", "a")][(n - 1) % 3]!,
      };
    }));
    const r = await run();
    expect(r.data?.cand_sort_applied).toBeNull();
    expect(r.issues.some((i) => i.id === "plp-sorting:cand:unjudged")).toBe(true);
  });

  it("prod that ignores sort while cand is client-rendered files no finding about cand", async () => {
    ({ restore } = mockFetch((url) =>
      new URL(url).hostname === "cand.com"
        ? { status: 200, body: clientRendered }
        : { status: 200, body: order("a", "b", "c") },
    ));
    const r = await run();
    expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
    expect(r.status).toBe("skipped");
  });

  it("an unrecorded --golden prod request (fetch throws) is inconclusive, not a pass", async () => {
    ({ restore } = mockFetch((url) =>
      new URL(url).hostname === "prod.com"
        ? { error: "replay: GET https://prod.com/categoria was not made during the recorded run" }
        : { status: 200, body: order("a", "b", "c") },
    ));
    const r = await run();
    expect(r.issues.find((i) => i.id === "plp-sorting:prod:unjudged")?.summary).toContain(
      "fetch failed",
    );
    expect(r.status).not.toBe("pass");
  });
});
