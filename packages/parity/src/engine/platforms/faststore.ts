import type { PageSectionAdapter } from "./index.ts";

/**
 * FastStore UI component names that wrap a whole page rather than one part of it. Taking one as a
 * root would put the page in one section (a home's `data-fs-home` around every block). The same list
 * deco's heatmap anchors use to find a FastStore section, so both read a page alike.
 */
const WRAPPER = /^(home|page|layout|content|main|root|wrapper|container|region|grid)$/;

/**
 * FastStore marks each UI component with a `data-fs-<component>` attribute and writes no section
 * key, so the OUTERMOST marked element is the section-sized one (`hero`, `product-shelf`, `navbar`);
 * the nearest is a card or a link. The alphabetically first such attribute names it, so attribute
 * order never matters. A section a porter marked `data-section` (a FastStore target without deco's
 * key) and FastStore's own `section-<name>` class name it before that.
 */
export const faststorePageSections: PageSectionAdapter = {
  platform: "vtex-fs",
  nests: true,
  nameOf: (_tag, attrs) => {
    if (attrs["data-section"]) return attrs["data-section"];
    const own = (attrs.class ?? "").split(/\s+/).find((c) => /^section-[a-z][a-z\d-]+$/.test(c));
    if (own) return own.slice("section-".length);
    const fs = Object.keys(attrs)
      .filter((a) => a.startsWith("data-fs-"))
      .sort()
      .map((a) => a.slice("data-fs-".length))
      .find((n) => !WRAPPER.test(n));
    return fs ?? null;
  },
};
