/**
 * The declared sections of a page open in the capture's browser, with where each one is: the live counterpart of
 * `declared-read.ts`, for the first plan of a migration (the recording comes after it). Same adapter, same boxes
 * (`boxFromTree`'s rule: an element's own box, or what is seen inside a wrapper with no area of its own, never what
 * overflows it), read with `getBoundingClientRect` instead of a recorded tree.
 */
import type { Page } from "playwright";
import { boxKeySelector } from "../engine/golden-section.ts";
import { platformDeclared } from "../engine/platforms/index.ts";
import type { DeclaredView, Rect } from "./declared-plan.ts";

export async function declaredOnPage(page: Page, viewport: string): Promise<DeclaredView | null> {
  const html = await page.content().catch(() => "");
  const d = html ? platformDeclared(html) : null;
  if (!d) return null;
  const keys = [...new Set(d.sections.flatMap((s) => s.elements))];
  const read = await page
    .evaluate((sels: string[]) => {
      const width = document.body.getBoundingClientRect().width;
      const seen = (el: Element) => {
        const r = el.getBoundingClientRect();
        const st = getComputedStyle(el);
        return (
          r.width > 0 &&
          r.height > 0 &&
          r.x < width &&
          r.x + r.width > 0 &&
          // An ancestor's opacity or visibility hides it too (an off-canvas menu), as `boxFromTree` reads it.
          (typeof el.checkVisibility !== "function" ||
            el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) &&
          st.visibility !== "hidden" &&
          st.display !== "none" &&
          st.opacity !== "0"
        );
      };
      const doc = (r: DOMRect) => ({
        x: r.x + window.scrollX,
        y: r.y + window.scrollY,
        width: r.width,
        height: r.height,
      });
      const boxes = sels.map((sel) => {
        let el: Element | null = null;
        try {
          el = document.querySelector(sel);
        } catch {
          return null;
        }
        if (!el) return null;
        if (seen(el)) return [doc(el.getBoundingClientRect())];
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") return [];
        return Array.from(el.querySelectorAll("*"))
          .filter(seen)
          .map((e) => doc(e.getBoundingClientRect()));
      });
      return { boxes, height: document.body.getBoundingClientRect().height };
    }, keys.map(boxKeySelector))
    .catch(() => null);
  const byKey = new Map(keys.map((k, i) => [k, read?.boxes[i]]));
  const union = (rs: Rect[]): Rect | null => {
    if (!rs.length) return null;
    const x = Math.min(...rs.map((r) => r.x));
    const y = Math.min(...rs.map((r) => r.y));
    return {
      x,
      y,
      width: Math.max(...rs.map((r) => r.x + r.width)) - x,
      height: Math.max(...rs.map((r) => r.y + r.height)) - y,
    };
  };
  return {
    viewport,
    sections: d.sections.map((s) => {
      if (!read) return s;
      const got = s.elements.map((k) => byKey.get(k));
      // An element the page no longer has (it moved since the DOM was read) is unknown, not unseen.
      if (got.some((g) => g === null || g === undefined))
        return s.elements.length ? s : { ...s, box: null };
      return { ...s, box: union(got.flat() as Rect[]) };
    }),
    ...(read?.height ? { height: read.height } : {}),
  };
}
