import { describe, expect, it } from "vitest";
import { type ElLike, type LibraryComponent, resolveComponent } from "../../../cockpit/src/lib/resolve.ts";

/** A tiny DOM: `el("div", {attrs}, parent)`; `matches` understands `tag` and `.class` only. */
function el(tag: string, attrs: Record<string, string> = {}, parent: ElLike | null = null): ElLike {
  const classes = (attrs.class ?? "").split(" ").filter(Boolean);
  return {
    parentElement: parent,
    getAttribute: (n) => attrs[n] ?? null,
    matches: (sel) => {
      if (sel === "!!bad") throw new Error("SyntaxError");
      return sel.startsWith(".") ? classes.includes(sel.slice(1)) : sel === tag;
    },
  };
}

const lib: LibraryComponent[] = [
  { name: "Header", liveType: "site/sections/Header", selector: "header" },
  { name: "Banner", liveType: "site/sections/Banner", selector: ".banner" },
  { name: "Footer", liveType: null, selector: ".footer", pages: ["/other"] },
  { name: "Broken", selector: "!!bad" },
];

describe("resolveComponent", () => {
  it("resolves by the nearest data-section the plan knows (liveType)", () => {
    const section = el("section", { "data-section": "site/sections/Banner" });
    const inner = el("a", {}, el("div", {}, section));
    expect(resolveComponent(inner, lib)).toEqual({ component: "Banner", by: "section" });
  });

  it("matches a component the plan named from the manifest key when it has no liveType", () => {
    const header = el("header", { "data-manifest-key": "site/sections/Redesign/RedesignHeader.tsx" });
    const r = resolveComponent(el("a", {}, header), [{ name: "Redesign/RedesignHeader" }, ...lib]);
    expect(r).toEqual({ component: "Redesign/RedesignHeader", by: "section" });
  });

  it("also reads data-manifest-key", () => {
    const section = el("div", { "data-manifest-key": "site/sections/Header" });
    expect(resolveComponent(el("span", {}, section), lib)?.component).toBe("Header");
  });

  it("prefers the section attribute over a selector that matches higher up", () => {
    const wrapper = el("div", { class: "banner" });
    const section = el("div", { "data-section": "site/sections/Header" }, wrapper);
    expect(resolveComponent(el("b", {}, section), lib)).toEqual({ component: "Header", by: "section" });
  });

  it("falls back to the deepest ancestor a component selector matches", () => {
    const outer = el("header", {});
    const inner = el("div", { class: "banner" }, outer);
    const leaf = el("a", {}, inner);
    expect(resolveComponent(leaf, lib)).toEqual({ component: "Banner", by: "selector" });
  });

  it("ignores a section type the plan does not know and keeps looking", () => {
    const unknown = el("div", { "data-section": "site/sections/Mystery", class: "banner" });
    expect(resolveComponent(el("p", {}, unknown), lib)).toEqual({ component: "Banner", by: "selector" });
  });

  it("false positive: a click outside every component resolves to null, not a guess", () => {
    const body = el("body");
    const stray = el("div", { class: "unrelated" }, el("main", {}, body));
    expect(resolveComponent(stray, lib)).toBeNull();
    expect(resolveComponent(null, lib)).toBeNull();
  });

  it("a selector the browser rejects is no match and does not throw", () => {
    expect(resolveComponent(el("div"), [{ name: "Broken", selector: "!!bad" }])).toBeNull();
  });

  it("only offers components of the page being compared", () => {
    const footer = el("div", { class: "footer" });
    expect(resolveComponent(footer, lib, "/")).toBeNull();
    expect(resolveComponent(footer, lib, "/other")?.component).toBe("Footer");
  });
});
