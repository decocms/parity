import { describe, expect, it } from "vitest";
import type { Page } from "playwright";
import { formatSettleCaveat, waitForLayoutStable } from "../../src/engine/collect.ts";

/**
 * A page whose layout signature is a function of the sample number. Standing in
 * for a browser is enough here: the logic under test is "when do I stop
 * looking", and the stub's `waitForTimeout` is instant so a growing page has to
 * be terminated by the budget, exactly as a real one is.
 */
function fakePage(signature: (n: number) => { height: number; elements: number }): Page {
  let i = 0;
  return {
    evaluate: async () => signature(i++),
    waitForTimeout: async () => undefined,
  } as unknown as Page;
}

describe("waitForLayoutStable", () => {
  it("returns as soon as the signature repeats", async () => {
    const got = await waitForLayoutStable(fakePage(() => ({ height: 5892, elements: 1200 })));
    expect(got.stable).toBe(true);
    expect(got.heightPx).toBe(5892);
  });

  // The migration case: prod renders the product grid server-side, the port
  // fetches it in the browser. A page still growing has to be reported as such,
  // because the alternative is a 51,000px "height regression" that is really
  // "you looked too early".
  it("gives up honestly on a page that keeps growing", async () => {
    const got = await waitForLayoutStable(
      fakePage((n) => ({ height: 1000 + n * 500, elements: 500 + n * 20 })),
      300,
    );
    expect(got.stable).toBe(false);
    expect(got.waitedMs).toBeLessThan(3_000);
  });

  // A CSR grid that fills a fixed-height container changes the element count
  // and not the height, so height alone would call it settled.
  it("keeps waiting while elements appear at a constant height", async () => {
    const filling = fakePage((n) => ({ height: 4000, elements: 500 + n * 20 }));
    expect((await waitForLayoutStable(filling, 250)).stable).toBe(false);
  });

  it("survives an evaluate that throws", async () => {
    const page = {
      evaluate: async () => {
        throw new Error("navigation destroyed the context");
      },
      waitForTimeout: async () => undefined,
    } as unknown as Page;
    expect((await waitForLayoutStable(page, 500)).stable).toBe(false);
  });
});

describe("formatSettleCaveat", () => {
  it("says nothing when the page settled", () => {
    expect(formatSettleCaveat("prod", { stable: true, heightPx: 100, waitedMs: 400, samples: 3 })).toBeNull();
  });

  it("names the side, the wait and the height it measured anyway", () => {
    const line = formatSettleCaveat("cand", {
      stable: false,
      heightPx: 5892,
      waitedMs: 8000,
      samples: 40,
    });
    expect(line).toContain("cand");
    expect(line).toContain("8000ms");
    expect(line).toContain("5892px");
    expect(line).toContain("timing artifact");
  });
});
