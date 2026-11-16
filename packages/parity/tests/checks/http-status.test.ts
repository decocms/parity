import { describe, expect, it } from "vitest";
import { httpStatusParity } from "../../src/checks/http-status.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

describe("httpStatusParity", () => {
  it("passes when both sides return matching 2xx", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", status: 200, side: "prod" })],
        candPages: [makePageCapture({ url: "https://x.com/", status: 200, side: "cand" })],
      }),
    );
    expect(r.status).toBe("pass");
    expect(r.issues).toEqual([]);
  });

  it("fails as critical when statuses diverge (200 vs 404)", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/", status: 200, side: "prod" })],
        candPages: [makePageCapture({ url: "https://x.com/", status: 404, side: "cand" })],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues[0]?.severity).toBe("critical");
    expect(r.issues[0]?.summary).toMatch(/prod=200/);
    expect(r.issues[0]?.summary).toMatch(/cand=404/);
  });

  it("flags pages only in prod as high (regression risk)", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/orphan", side: "prod" })],
        candPages: [],
      }),
    );
    expect(r.status).toBe("warn");
    const orphan = r.issues.find((i) => i.id.includes("missing-cand"));
    expect(orphan?.severity).toBe("high");
  });

  it("single-site mode (prod vazio, cand com páginas): skipa sem flagear", () => {
    // parity e2e: por convenção prodPages é [] e candPages tem o conteúdo.
    // Flagear "missing-prod" pra TODA página de cand é ruído puro.
    const r = httpStatusParity(
      makeContext({
        prodPages: [],
        candPages: [
          makePageCapture({ url: "https://x.com/new", side: "cand" }),
          makePageCapture({ url: "https://x.com/other", side: "cand" }),
        ],
      }),
    );
    expect(r.status).toBe("skipped");
    expect(r.issues).toEqual([]);
  });

  it("pairs by pathname + viewport (different hosts allowed)", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [makePageCapture({ url: "https://prod.example/", side: "prod", status: 200 })],
        candPages: [makePageCapture({ url: "https://cand.example/", side: "cand", status: 500 })],
      }),
    );
    expect(r.status).toBe("fail");
    expect(r.issues).toHaveLength(1);
  });

  it("emits evidence screenshots on divergence", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [
          makePageCapture({
            url: "https://x.com/",
            status: 200,
            side: "prod",
            screenshotPath: "/p.png",
          }),
        ],
        candPages: [
          makePageCapture({
            url: "https://x.com/",
            status: 500,
            side: "cand",
            screenshotPath: "/c.png",
          }),
        ],
      }),
    );
    expect(r.issues[0]?.evidence?.map((e) => e.path)).toEqual(["/p.png", "/c.png"]);
  });

  it("keys an orphan by path::viewport, never the absolute URL", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [makePageCapture({ url: "http://localhost:5173/blog?page=2", side: "prod" })],
        candPages: [],
      }),
    );
    expect(r.issues[0]?.page).toBe("/blog::mobile");
    expect(r.issues[0]?.details).toContain("http://localhost:5173/blog?page=2");
  });

  describe("uncaptured pages (status 0)", () => {
    const pair = (candStatus: number, prodStatus = 200) =>
      makeContext({
        prodPages: [makePageCapture({ url: "https://x.com/a", status: prodStatus, side: "prod" })],
        candPages: [
          makePageCapture({
            url: "https://x.com/a",
            status: candStatus,
            side: "cand",
            durationMs: 70_000,
          }),
        ],
      });

    it("is one inconclusive finding, not a critical divergence, and not a pass", () => {
      const r = httpStatusParity(pair(0));
      expect(r.issues).toHaveLength(1);
      const i = r.issues[0];
      expect(i?.id).toBe("http-status:not-captured:/a::mobile");
      expect(i?.inconclusive).toBe(true);
      expect(i?.severity).not.toBe("critical");
      expect(i?.summary).toMatch(/cand page was not captured.*70s/);
      expect(r.status).toBe("warn");
      expect(r.data).toMatchObject({ pairs: 0, uncaptured: 1 });
    });

    it("counts an uncaptured pair as inconclusive, never passed, never failed", () => {
      const r = httpStatusParity(pair(0));
      expect(r).toMatchObject({ unit: "page-pair", compared: 0, passed: 0, inconclusive: 1 });
    });

    it("counts a mixed run: uncaptured is inconclusive, a divergence is compared and not passed", () => {
      const r = httpStatusParity(
        makeContext({
          prodPages: [
            makePageCapture({ url: "https://x.com/a", status: 200, side: "prod" }),
            makePageCapture({ url: "https://x.com/b", status: 200, side: "prod" }),
            makePageCapture({ url: "https://x.com/c", status: 200, side: "prod" }),
          ],
          candPages: [
            makePageCapture({ url: "https://x.com/a", status: 0, side: "cand" }),
            makePageCapture({ url: "https://x.com/b", status: 500, side: "cand" }),
            makePageCapture({ url: "https://x.com/c", status: 200, side: "cand" }),
          ],
        }),
      );
      expect(r.issues.filter((i) => i.inconclusive).map((i) => i.page)).toEqual(["/a::mobile"]);
      expect(r).toMatchObject({ compared: 2, passed: 1, inconclusive: 1 });
    });

    it("names prod when prod is the uncaptured side", () => {
      const r = httpStatusParity(pair(200, 0));
      expect(r.issues[0]?.summary).toMatch(/prod page was not captured/);
      expect(r.issues[0]?.inconclusive).toBe(true);
    });

    it("keeps a real 404/500 on cand critical and compared", () => {
      for (const status of [404, 500]) {
        const r = httpStatusParity(pair(status));
        expect(r.status).toBe("fail");
        expect(r.issues[0]?.severity).toBe("critical");
        expect(r.issues[0]?.inconclusive).toBeUndefined();
        expect(r.data).toMatchObject({ pairs: 1, uncaptured: 0 });
      }
    });
  });
});
