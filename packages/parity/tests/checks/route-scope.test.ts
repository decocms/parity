import { describe, expect, it } from "vitest";
import { ALL_CHECKS, getCheckByName, runCheckTimed } from "../../src/checks/index.ts";
import { allowsEverything } from "../../src/scope/routes.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const scope = { allow: ["/inspira", "/inspira/**"], deny: [] as string[] };
const store = (side: "prod" | "cand", path: string, over = {}) =>
  makePageCapture({
    side,
    url: `https://loja.example.com${path}`,
    finalUrl: `https://loja.example.com${path}`,
    // A storefront page full of things checks love to flag.
    html: `<html><head><title></title></head><body><header><nav><a href="/electrolux">x</a></nav></header></body></html>`,
    status: path === "/electrolux" ? 500 : 200,
    ...over,
  });

describe("withRouteScope on every registered check", () => {
  it("has a floor of checks", () => expect(ALL_CHECKS.length).toBeGreaterThanOrEqual(40));

  // False-positive fixture: only storefront pages were captured (a 500 on one of them). A scoped
  // migration must not see a finding or a pass from any check: every one has nothing to judge.
  it.each(ALL_CHECKS.map((c) => [c.name, c] as const))("%s: out-of-scope captures are never judged", async (_n, check) => {
    const ctx = makeContext({
      scope,
      prodPages: [store("prod", "/"), store("prod", "/electrolux")],
      candPages: [store("cand", "/"), store("cand", "/electrolux")],
    });
    const r = await runCheckTimed(check, ctx);
    expect(r.status, `${check.name}: ${r.summary}`).toBe("skipped");
    expect(r.issues.filter((i) => !i.inconclusive)).toEqual([]);
  });

  it("a page requested in scope that redirected out is withheld as inconclusive, not judged and not a pass", async () => {
    const ctx = makeContext({
      scope,
      prodPages: [store("prod", "/inspira/a", { finalUrl: "https://loja.example.com/electrolux" })],
      candPages: [store("cand", "/inspira/a")],
    });
    const check = getCheckByName("http-status-parity")!;
    expect(check).toBeDefined();
    const r = await runCheckTimed(check, ctx);
    expect(r.status).not.toBe("pass");
    expect(r.issues.some((i) => i.id.includes("left-scope") && i.inconclusive)).toBe(true);
  });

  it("without a scope nothing is filtered (opt-in)", async () => {
    const check = getCheckByName("http-status-parity")!;
    const r = await runCheckTimed(
      check,
      makeContext({ prodPages: [store("prod", "/electrolux")], candPages: [store("cand", "/electrolux")] }),
    );
    expect(r.status).not.toBe("skipped");
  });
});

describe("flows follow the shape of the list", () => {
  it("a fence-off list keeps flows; a narrow list does not", () => {
    expect(allowsEverything({ allow: ["/**"], deny: ["/account/**"] })).toBe(true);
    expect(allowsEverything({ allow: ["/inspira", "/inspira/**"], deny: [] })).toBe(false);
  });
});

describe("link checks on an in-scope home whose nav only points at the storefront", () => {
  const home = (side: "prod" | "cand") =>
    makePageCapture({
      side,
      url: "https://loja.example.com/inspira",
      finalUrl: "https://loja.example.com/inspira",
      html: `<html><body><header><nav><a href="/electrolux">a</a><a href="/eletrodomesticos/fogao">b</a></nav></header><footer><a href="/account">c</a></footer></body></html>`,
    });
  it.each(["nav-links-health", "footer-links-health", "link-target-content"])(
    "%s: nothing inside routes.json to probe is skipped (no network, never a pass)",
    async (name) => {
      const r = await runCheckTimed(getCheckByName(name)!, makeContext({ scope, prodPages: [home("prod")], candPages: [home("cand")] }));
      expect(r.status).toBe("skipped");
    },
  );
});
