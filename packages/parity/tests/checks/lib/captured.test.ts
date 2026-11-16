import { describe, expect, it } from "vitest";
import { withCapturedPairs } from "../../../src/checks/lib/captured.ts";
import type { CheckResult } from "../../../src/types/schema.ts";
import { makeContext } from "../../helpers/make-context.ts";
import { makePageCapture } from "../../helpers/make-page-capture.ts";

/** Records which URLs the wrapped check was handed, and passes cleanly. */
function spy(seen: string[]) {
  const check = (ctx: {
    prodPages: { url: string }[];
    candPages: { url: string }[];
  }): CheckResult => {
    for (const p of [...ctx.prodPages, ...ctx.candPages]) seen.push(p.url);
    return { name: "spy", status: "pass", severity: "low", durationMs: 0, summary: "", issues: [] };
  };
  Object.defineProperty(check, "name", { value: "spy" });
  return check as Parameters<typeof withCapturedPairs>[0];
}

describe("withCapturedPairs", () => {
  it("withholds a pair with an uncaptured side on both sides and is not a pass", async () => {
    const seen: string[] = [];
    const r = await withCapturedPairs(spy(seen))(
      makeContext({
        prodPages: [
          makePageCapture({ url: "https://x.com/a", side: "prod" }),
          makePageCapture({ url: "https://x.com/b", side: "prod" }),
        ],
        candPages: [
          makePageCapture({ url: "https://x.com/a", side: "cand", status: 0 }),
          makePageCapture({ url: "https://x.com/b", side: "cand" }),
        ],
      }),
    );
    expect(seen.sort()).toEqual(["https://x.com/b", "https://x.com/b"]);
    expect(r.status).toBe("warn");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]).toMatchObject({ inconclusive: true, id: "spy:not-captured:/a::mobile" });
  });

  it("is transparent when every page was captured (false-positive fixture)", async () => {
    const seen: string[] = [];
    const r = await withCapturedPairs(spy(seen))(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/a", side: "prod" })],
        candPages: [makePageCapture({ url: "https://x.com/a", side: "cand", status: 404 })],
      }),
    );
    expect(seen).toHaveLength(2);
    expect(r.status).toBe("pass");
    expect(r.issues).toEqual([]);
  });

  it("adds the withheld pair to `inconclusive` of a counting check, and leaves a non-counting one uncounted", async () => {
    const pages = {
      prodPages: [
        makePageCapture({ url: "https://x.com/a", side: "prod" }),
        makePageCapture({ url: "https://x.com/b", side: "prod" }),
      ],
      candPages: [
        makePageCapture({ url: "https://x.com/a", side: "cand", status: 0 }),
        makePageCapture({ url: "https://x.com/b", side: "cand" }),
      ],
    };
    const counting = (): CheckResult => ({
      name: "counting",
      status: "pass",
      severity: "low",
      durationMs: 0,
      summary: "",
      issues: [],
      unit: "page-pair",
      compared: 1,
      passed: 1,
    });
    const wrap = (fn: () => CheckResult, name: string) => {
      Object.defineProperty(fn, "name", { value: name });
      return withCapturedPairs(fn as Parameters<typeof withCapturedPairs>[0]);
    };
    const c = await wrap(counting, "counting")(makeContext(pages));
    expect([c.compared, c.passed, c.inconclusive]).toEqual([1, 1, 1]);
    const n = await withCapturedPairs(spy([]))(makeContext(pages));
    expect(n.compared).toBeUndefined();
    expect(n.inconclusive).toBeUndefined();
  });
});
