import { describe, expect, it } from "vitest";
import { type StressRequest, analyzeStress } from "../../src/commands/stress.ts";

const req = (
  method: string,
  url: string,
  bodyHash: string | null,
  status: number | null,
  at = 0,
): StressRequest => ({
  method,
  url,
  bodyHash,
  status,
  at,
});

describe("analyzeStress", () => {
  it("same method + URL + body twice is a duplicate; a different body is not", () => {
    const r = analyzeStress(
      [
        req("POST", "https://s/_serverFn/add", "aaa", 200),
        req("POST", "https://s/_serverFn/add", "aaa", 200, 40),
        req("POST", "https://s/_serverFn/add", "bbb", 200, 80),
        req("GET", "https://s/api/cart", null, 200, 90),
      ],
      { clicks: 10, disabledAfterFirstClick: false, consoleErrors: [] },
    );
    expect(r.requests).toBe(4);
    expect(r.mutations).toBe(3);
    expect(r.duplicates).toHaveLength(1);
    expect(r.duplicates[0]).toMatchObject({ method: "POST", count: 2, bodyHash: "aaa" });
  });

  it("a guarded control: one request, disabled after the first click, nothing duplicated or failed", () => {
    const r = analyzeStress([req("POST", "https://s/add", "aaa", 200)], {
      clicks: 10,
      disabledAfterFirstClick: true,
      consoleErrors: [],
    });
    expect(r.duplicates).toEqual([]);
    expect(r.failed).toEqual([]);
  });

  it("4xx/5xx and requests that never answered are reported as failed", () => {
    const r = analyzeStress(
      [req("POST", "https://s/add", "a", 500), req("POST", "https://s/add2", "b", null)],
      { clicks: 2, disabledAfterFirstClick: null, consoleErrors: ["boom"] },
    );
    expect(r.failed.map((f) => f.url)).toEqual(["https://s/add", "https://s/add2"]);
  });
});
