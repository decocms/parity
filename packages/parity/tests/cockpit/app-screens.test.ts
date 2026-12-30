import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appTarget, readsOf } from "../../../cockpit/src/lib/app-screens.ts";
import type { HubOverview, LibComponent, PlanOverview } from "../../../cockpit/src/lib/hub.ts";
import { readinessAction } from "../../../cockpit/src/lib/readiness.ts";

const hub = (o: Partial<HubOverview> = {}) =>
  ({ hasState: true, components: null, ...o }) as HubOverview;
const plan = { pages: [] } as unknown as PlanOverview;
const library: LibComponent[] = [];

describe("what a read says about the App's screens", () => {
  it("a plan that is not there is `none`; one that did not answer is `failed`", () => {
    expect(readsOf(hub({ hasState: false }), null, library)).toEqual({ run: "ok", plan: "none" });
    expect(readsOf(hub(), null, library)).toEqual({ run: "ok", plan: "failed" });
  });
  it("nothing answered: nothing is known, so nothing is `none`", () => {
    expect(readsOf(null, null, null)).toEqual({ run: "failed", plan: "failed" });
    expect(readsOf(null, null, library).plan).toBe("failed");
  });
  it("a library that failed is not a library with no components", () => {
    expect(readsOf(hub(), plan, null).plan).toBe("failed");
    expect(readsOf(hub(), plan, []).plan).toBe("ok");
  });
  it("the overview failing does not hide a plan that was read", () => {
    expect(readsOf(null, plan, library)).toEqual({ run: "failed", plan: "ok" });
  });
});

describe("where the App opens a link", () => {
  // Every link `readinessAction` gives a button to, from its source: one the App has no screen for must be
  // on the list below, where the row says it is in the browser in place of a button that does nothing.
  const src = readFileSync(
    join(import.meta.dirname, "..", "..", "..", "cockpit", "src", "lib", "readiness.ts"),
    "utf8",
  );
  const links = [
    ...new Set(
      [...src.matchAll(/link(?: === |\.startsWith\()"([^"]+)"/g)].map((m) => m[1] as string),
    ),
  ].map((l) => (l.endsWith(":") ? `${l}/x` : l));

  it("has a screen for each, or is listed as browser only", () => {
    expect(links.length).toBeGreaterThanOrEqual(6);
    for (const link of links)
      expect(
        readinessAction({ id: "x", label: "", status: "fail", detail: "", link }),
        link,
      ).not.toBeNull();
    expect(links.filter((l) => !appTarget(l))).toEqual(["qa-checklist"]);
  });
  it("carries what to open", () => {
    expect(appTarget("page:/a:b")).toEqual({ screen: "pages", sheet: "/a:b" });
    expect(appTarget("card:q1")).toEqual({ screen: "board", lens: "work", card: "q1" });
    expect(appTarget("components")).toEqual({ screen: "board", lens: "components" });
    expect(appTarget("run:1")).toBeNull();
  });
});
