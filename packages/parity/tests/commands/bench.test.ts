import { describe, expect, it } from "vitest";
import { BENCH_ROUTE, BENCH_SELECTOR, benchUrl, isHarnessSide } from "../../src/commands/bench.ts";

describe("benchUrl", () => {
  it("targets the harness route with the component name", () => {
    const u = new URL(benchUrl("http://localhost:3000", "Header"));
    expect(u.pathname).toBe(BENCH_ROUTE);
    expect(u.searchParams.get("component")).toBe("Header");
    expect(u.searchParams.get("props")).toBeNull();
  });

  it("keeps a base path on the harness base URL", () => {
    expect(benchUrl("http://localhost:3000/", "Header")).toContain(BENCH_ROUTE);
  });

  // Props routinely carry `&`, `#`, `+` and `=` — URLs, query strings, hex
  // colors. Passed as raw JSON, half the object silently disappears and the
  // symptom is "the component renders wrong in the bench only".
  it("base64s the props so URL-hostile characters survive", () => {
    const props = {
      href: "https://x.test/a?b=1&c=2#frag",
      color: "#ff0000",
      copy: "50% + more",
    };
    const u = new URL(benchUrl("http://localhost:3000", "Hero", props));
    const raw = u.searchParams.get("props");
    expect(raw).toBeTruthy();
    expect(JSON.parse(Buffer.from(raw as string, "base64").toString("utf8"))).toEqual(props);
  });

  it("round-trips nested props unchanged", () => {
    const props = { items: [{ a: 1 }, { a: 2 }], nested: { deep: { ok: true } } };
    const raw = new URL(benchUrl("http://x.test", "C", props)).searchParams.get("props");
    expect(JSON.parse(Buffer.from(raw as string, "base64").toString("utf8"))).toEqual(props);
  });

  it("distinguishes absent props from empty props", () => {
    expect(new URL(benchUrl("http://x.test", "C")).searchParams.get("props")).toBeNull();
    expect(new URL(benchUrl("http://x.test", "C", {})).searchParams.get("props")).toBeTruthy();
  });
});

describe("isHarnessSide", () => {
  // Passing a selector is the signal "this URL is a page, and the component is
  // at this selector on it". That is what makes the one-sided mode work before
  // a source dev server exists.
  it("treats a side with no explicit selector as a harness", () => {
    expect(isHarnessSide(undefined)).toBe(true);
    expect(isHarnessSide(BENCH_SELECTOR)).toBe(false);
    expect(isHarnessSide("header .nav")).toBe(false);
  });
});
