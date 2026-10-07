import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { disposition, loadPlan, mergePlanDecisions } from "../../src/migrate/plan.js";
import {
  migrationOverview,
  setComponent,
  setComponentSelector,
  setPage,
  startReindex,
} from "../../src/server/cockpit-actions.js";
import { makeTmpDir } from "../helpers/tmp-dir.js";

const plan = {
  url: "https://shop.example",
  timestamp: "2026-09-01T00:00:00Z",
  source: { kind: "vtex-io", label: "VTEX IO", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [{ path: "/", kind: "home", status: "pending", components: ["header", "footer"] }],
  components: [
    { name: "header", scope: "global", status: "pending", origin: "capture" },
    { name: "footer", scope: "global", status: "pending", origin: "capture" },
  ],
};

describe("cockpit actions — the decisions a person makes, written to the plan", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());
  const seed = () => {
    tmp = makeTmpDir();
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(plan));
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({
        phase: "parity",
        target: { name: "faststore-v4", repo: "acme/shop" },
        stack: [{ pr: 7 }],
      }),
    );
    return tmp.path;
  };

  it("as-is is recorded in the plan the orchestrator reads", () => {
    const dir = seed();
    setComponent(dir, "footer", "as-is");
    expect(loadPlan(dir)?.components.find((c) => c.name === "footer")?.status).toBe("as-is");
  });

  it("refuses an unknown status and an unknown component instead of writing nothing", () => {
    const dir = seed();
    expect(() => setComponent(dir, "footer", "shipped")).toThrow(/status must be one of/);
    expect(() => setComponent(dir, "nope", "done")).toThrow(/no component/);
    expect(() => setPage(dir, "/nope", "done")).toThrow(/no page/);
  });

  it("an upgrade with only a design stays 'upgrade' — Figma is not a site to pixel-diff against", () => {
    const dir = seed();
    setComponent(dir, "header", "upgrade", {
      note: "sticky on scroll",
      design: "https://figma.com/design/abc",
    });
    const c = loadPlan(dir)?.components.find((x) => x.name === "header");
    expect(c?.reference).toMatchObject({
      url: "",
      note: "sticky on scroll",
      design: "https://figma.com/design/abc",
    });
    expect(disposition(c as never)).toBe("upgrade");
    setComponent(dir, "header", "upgrade", { url: "https://staging.example" });
    expect(disposition(loadPlan(dir)?.components.find((x) => x.name === "header") as never)).toBe(
      "validate",
    );
  });

  it("refuses a design that is not a URL", () => {
    const dir = seed();
    expect(() => setComponent(dir, "header", "upgrade", { design: "the figma" })).toThrow(
      /not a URL/,
    );
  });

  it("a selector a person picked survives a re-capture's merge", () => {
    const dir = seed();
    setComponentSelector(dir, "footer", "footer.site-footer");
    const fresh = JSON.parse(JSON.stringify(plan));
    fresh.components[1].selector = "html > body > div:nth-of-type(2)"; // the detector's guess again
    const { plan: merged } = mergePlanDecisions(fresh, loadPlan(dir));
    expect(merged.components.find((c) => c.name === "footer")?.selector).toBe("footer.site-footer");
  });

  it("marks a page", () => {
    const dir = seed();
    setPage(dir, "/", "done");
    expect(loadPlan(dir)?.pages[0]?.status).toBe("done");
  });

  it("the overview links the repo and the stack's PRs", () => {
    const dir = seed();
    const o = migrationOverview(dir);
    expect(o?.target.repoUrl).toBe("https://github.com/acme/shop");
    expect(o?.stack[0]?.prUrl).toBe("https://github.com/acme/shop/pull/7");
    expect(o?.source.prodUrl).toBe("https://shop.example");
  });

  it("no plan and no state → no overview, not an empty one", () => {
    tmp = makeTmpDir();
    expect(migrationOverview(tmp.path)).toBeNull();
    expect(() => startReindex(tmp.path)).toThrow(/no prod URL/);
  });
});
