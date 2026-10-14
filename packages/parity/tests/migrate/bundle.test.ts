import { describe, expect, it } from "vitest";
import {
  compactComponentHtml,
  dedupeRepeatedChildren,
  isGlobalRole,
  planComponentDedup,
  toMigratedComponent,
  viewportDeltas,
} from "../../src/migrate/bundle.ts";
import type { ExtractedComponent } from "../../src/types/extract.ts";

const shelf = `<ul>${Array.from({ length: 6 }, (_, i) => `<li class="card"><span>Product ${i}</span></li>`).join("")}</ul>`;

describe("dedupeRepeatedChildren", () => {
  it("collapses identical siblings to one representative + marker", () => {
    const { html, collapsed } = dedupeRepeatedChildren(shelf);
    expect(collapsed).toBe(5);
    expect((html.match(/<li/g) ?? []).length).toBe(1);
    expect(html).toContain("×6 itens idênticos omitidos");
  });

  it("leaves distinct children alone", () => {
    const { collapsed } = dedupeRepeatedChildren("<div><a>x</a><button>y</button></div>");
    expect(collapsed).toBe(0);
  });
});

describe("compactComponentHtml", () => {
  it("strips scripts/styles, purges utility classes, collapses repeats", () => {
    const html = `<section class="w-full flex product-shelf"><style>.x{}</style><script>1</script>${shelf}</section>`;
    const out = compactComponentHtml(html);
    expect(out.html).not.toContain("<script");
    expect(out.html).not.toContain("<style");
    expect(out.html).toContain("product-shelf"); // semantic class kept
    expect(out.html).not.toContain("w-full"); // utility class purged
    expect(out.collapsed).toBe(5);
    expect(out.truncated).toBe(false);
  });

  it("neutralizes base64 data-uri images", () => {
    const out = compactComponentHtml('<img src="data:image/png;base64,AAAABBBB">');
    expect(out.html).toContain("[data-uri]");
    expect(out.html).not.toContain("base64");
  });

  it("flags truncation past the char ceiling", () => {
    const big = `<div>${"x".repeat(20)}</div>`;
    const out = compactComponentHtml(big, 10);
    expect(out.truncated).toBe(true);
    expect(out.html).toContain("TRUNCATED");
  });
});

describe("planComponentDedup", () => {
  it("keeps first of each role+signature group, counting the rest", () => {
    const plan = planComponentDedup([
      { role: "carousel", signature: "DIV|shelf|4" },
      { role: "carousel", signature: "DIV|shelf|4" },
      { role: "carousel", signature: "DIV|shelf|4" },
      { role: "header", signature: "HEADER||3" },
      { role: "carousel", signature: "DIV|hero|1" }, // different signature → own entry
    ]);
    expect(plan).toEqual([
      { index: 0, repeated: 3 },
      { index: 3, repeated: 1 },
      { index: 4, repeated: 1 },
    ]);
  });

  it("does not merge same signature under different roles", () => {
    const plan = planComponentDedup([
      { role: "banner", signature: "DIV||2" },
      { role: "hero", signature: "DIV||2" },
    ]);
    expect(plan).toHaveLength(2);
  });
});

describe("toMigratedComponent / isGlobalRole", () => {
  const base: ExtractedComponent = {
    role: "header",
    selector: "header",
    html: "<header></header>",
    computedStyles: { display: "flex", gap: "16px" },
    screenshotPath: "/x.png",
    assets: { images: [], backgroundImages: [], fonts: [] },
    links: [],
    textContent: [],
  };

  it("adds tailwind IR and preserves the raw component", () => {
    const m = toMigratedComponent(base, [], "global");
    expect(m.tailwind).toEqual(expect.arrayContaining(["flex", "gap-4"]));
    expect(m.html).toBe("<header></header>");
    expect(m.scope).toBe("global");
    // Default path: per-viewport capture is opt-in, so nothing is added here.
    expect(m).not.toHaveProperty("viewportVariants");
  });

  it("recognizes global roles", () => {
    expect(isGlobalRole("header")).toBe(true);
    expect(isGlobalRole("footer-2")).toBe(true);
    expect(isGlobalRole("minicart-drawer")).toBe(true);
    expect(isGlobalRole("shelf-related")).toBe(false);
  });
});

describe("viewportDeltas", () => {
  const png = (s: string) => Buffer.from(s);
  const primary = { html: '<nav class="a">Menu</nav>', screenshot: png("M") };
  const ok = (viewport: string, html: string, shot: string) => ({
    viewport,
    status: "ok" as const,
    html,
    screenshot: png(shot),
  });

  it("drops a viewport whose HTML and screenshot match the primary", () => {
    const others = [
      // doubled whitespace only: normalises to the same HTML
      ok("tablet", '<nav  class="a">Menu</nav>', "M"),
      ok("desktop", '<nav class="a">Menu</nav>', "M"),
    ];
    expect(others).toHaveLength(2);
    expect(viewportDeltas(primary, others)).toEqual([]);
  });

  it("keeps each viewport that differs, with only the parts that differ", () => {
    const deltas = viewportDeltas(primary, [
      ok("tablet", '<nav class="a">Menu</nav>', "T"),
      ok("desktop", '<nav class="a">Home Shop Sale</nav>', "D"),
    ]);
    // Floor: both inputs are judged, not skipped.
    expect(deltas).toHaveLength(2);
    expect(deltas[0]).toEqual({ viewport: "tablet", keepScreenshot: true });
    expect(deltas[1]).toEqual({
      viewport: "desktop",
      html: '<nav class="a">Home Shop Sale</nav>',
      keepScreenshot: true,
    });
  });

  it("keeps a text-only difference instead of collapsing it as structurally equal", () => {
    const deltas = viewportDeltas(primary, [ok("desktop", '<nav class="a">Catalog</nav>', "M")]);
    expect(deltas).toHaveLength(1);
    expect(deltas[0]?.html).toBe('<nav class="a">Catalog</nav>');
    expect(deltas[0]?.keepScreenshot).toBe(false);
  });

  it("reports a selector that matched nothing as absent, never as identical", () => {
    const deltas = viewportDeltas(primary, [{ viewport: "desktop", status: "absent" }]);
    expect(deltas).toEqual([{ viewport: "desktop", absent: true, keepScreenshot: false }]);
  });

  it("reports a failed read as failed, not absent and not identical", () => {
    const deltas = viewportDeltas(primary, [
      { viewport: "desktop", status: "failed", reason: "boom" },
    ]);
    expect(deltas).toEqual([{ viewport: "desktop", failed: "boom", keepScreenshot: false }]);
  });
});
