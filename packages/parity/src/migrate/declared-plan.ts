/**
 * The plan of a store whose platform declares its sections (VTEX IO's block tree): each page's rows are its own
 * sections, in page order, each with the element it renders (`StructureAdapter.declared`). Nothing here knows a
 * platform: the adapter finds the sections and their elements, this file decides what a row is and how much of a
 * page the rows hold.
 *
 * The rules a plan made here keeps:
 *   - Every declared section is listed on its page with what it is (`sections`): a visual one is a row, a head tag,
 *     a tracker or one that renders nothing at load is not, and none of them is dropped.
 *   - A visual section the adapter found no element for is still a row, `unmatched`, with no selector: a made-up
 *     selector would capture some other element and a porter would port that.
 *   - A section is one port with every other section of the same component and structure (`portOf`): the same FAQ
 *     on twelve pages is one row serving twelve pages, whatever the store named each. Names never decide it.
 *   - An element inside another row's element, or the same element, is that row: the header's menus are the header.
 *   - Coverage is measured, never assumed: with no geometry read it is the sections alone, and a page with nothing
 *     to divide has no coverage (`null`), which is not 100%.
 */
import type { DeclaredSection } from "../engine/platforms/index.ts";
import type { PlanComponent, PlanPage } from "./plan.ts";

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** What a declared section is on its page. `unmatched`: visual, and no element was found for it. */
export type SectionKind = "visual" | "hidden" | "head" | "tracking" | "unmatched";

/** One viewport's reading of a page: its sections and, when geometry was read, where each one is. */
export interface DeclaredView {
  viewport: string;
  /** `box`: the visible extent of the section's elements; null = read, and nothing visible; absent = not read. */
  sections: Array<DeclaredSection & { box?: Rect | null }>;
  /** The page's height in CSS px at this viewport; absent = not read. */
  height?: number;
  /**
   * Other selectors read on the same DOM (a plan's rows that are not sections): the element each one names, and
   * where it is. `key` null = it names no element, or more than one.
   */
  located?: Record<string, { key: string | null; box?: Rect | null }>;
}

export interface DeclaredPageInput {
  path: string;
  kind: string;
  views: DeclaredView[];
}

/** Per page: how much of it the plan's rows hold. */
export interface PageCoverage {
  /** Visual sections of the page, and how many of them a row with an element holds. */
  sections: { visual: number; inRows: number };
  /** Share (0-1) of the page's height the rows' elements cover, per viewport read with geometry. */
  height?: Record<string, number>;
  /** The visual sections no row holds, by id: what is missing. */
  missing?: string[];
}

/** A page's declared section, as the plan lists it. */
export interface PlanSection {
  id: string;
  kind: SectionKind;
  /** The row that ports it; absent for a section that is no row. */
  row?: string;
  /** Rendered on these viewports only (absent = every viewport read). */
  viewports?: string[];
}

/** The nodes of a box tree read from `body` (`readBoxTree`), as a recording keeps them. */
export interface BoxTreeNode {
  key: string;
  rect: Rect;
  styles?: Record<string, string>;
}

/**
 * Where the elements at `keys` are, from a box tree: each element's own box, or, for one with no area of its own (a
 * wrapper of a fixed button), the extent of what it holds that is seen. Not the extent of everything inside an
 * element that has a box: text that overflows a collapsed block, or a menu parked off screen, would stretch it over
 * half the page. Null when nothing there is seen (a closed modal, a switch turned off).
 */
export function boxFromTree(
  nodes: readonly BoxTreeNode[],
  keys: readonly string[],
  /** The tree stopped at a cap: an element it does not reach is unknown (undefined), not unseen. */
  truncated = false,
): Rect | null | undefined {
  if (truncated && keys.some((k) => !nodes.some((n) => n.key === k))) return undefined;
  // The page's own width (the tree is read from `body`): a drawer parked beside it is not on the page.
  const width = nodes[0]?.rect.width ?? Number.POSITIVE_INFINITY;
  const seen = (n: BoxTreeNode) => {
    const st = n.styles ?? {};
    return (
      n.rect.width > 0 &&
      n.rect.height > 0 &&
      n.rect.x < width &&
      n.rect.x + n.rect.width > 0 &&
      st.visibility !== "hidden" &&
      st.display !== "none" &&
      st.opacity !== "0"
    );
  };
  const boxes: Rect[] = [];
  for (const k of keys) {
    const own = nodes.find((n) => n.key === k);
    if (own && seen(own)) {
      boxes.push(own.rect);
      continue;
    }
    if (own && (own.styles?.display === "none" || own.styles?.visibility === "hidden")) continue;
    // Under an element that is not drawn (transparent, hidden), nothing is, whatever its own style says: an
    // off-canvas menu inside a header is made invisible on its parent.
    const unseen = nodes.filter(
      (n) =>
        n.key.startsWith(`${k}>`) &&
        (n.styles?.opacity === "0" ||
          n.styles?.visibility === "hidden" ||
          n.styles?.display === "none"),
    );
    const inner = nodes.filter(
      (n) =>
        n.key.startsWith(`${k}>`) && seen(n) && !unseen.some((u) => n.key.startsWith(`${u.key}>`)),
    );
    // A wrapper with nothing seen inside, in a tree that stopped early, may hold what is past the cap. The tree is
    // pre-order: once a node after it lies outside it, the walk finished it, and only the tail can be cut.
    const at = own ? nodes.indexOf(own) : -1;
    if (!inner.length && truncated && !nodes.slice(at + 1).some((n) => !n.key.startsWith(`${k}>`)))
      return undefined;
    boxes.push(...inner.map((n) => n.rect));
  }
  return union(boxes);
}

function union(boxes: readonly Rect[]): Rect | null {
  if (!boxes.length) return null;
  const x0 = Math.min(...boxes.map((b) => b.x));
  const y0 = Math.min(...boxes.map((b) => b.y));
  const x1 = Math.max(...boxes.map((b) => b.x + b.width));
  const y1 = Math.max(...boxes.map((b) => b.y + b.height));
  return { x: x0, y: y0, width: x1 - x0, height: y1 - y0 };
}

/** What a section is in one view. */
function kindIn(s: DeclaredView["sections"][number]): SectionKind {
  if (s.kind) return s.kind;
  if (!s.elements.length) return "unmatched";
  if (s.box !== undefined) return s.box && s.box.width * s.box.height > 0 ? "visual" : "hidden";
  return s.empty ? "hidden" : "visual";
}

/**
 * The port a section is: its slot, what implements it, and, for a layout block with no look of its own, what it
 * holds. Two sections with one port are built once and serve each other's pages with their own content.
 */
export const portOf = (s: DeclaredSection): string =>
  [s.slot ?? "page", s.impl ?? s.component, s.container ? s.shape : ""].join("|");

const ORDER: SectionKind[] = ["visual", "unmatched", "hidden", "head", "tracking"];

/** Inside `outer`'s element, or the same element. */
const within = (inner: string, outer: string) => inner === outer || inner.startsWith(`${outer}>`);

/** The intervals' total length, overlaps counted once, clipped to `[0, max]`. */
function covered(spans: Array<[number, number]>, max: number): number {
  const s = spans
    .map(([a, b]): [number, number] => [Math.max(0, a), Math.min(max, b)])
    .filter(([a, b]) => b > a)
    .sort((a, b) => a[0] - b[0]);
  let total = 0;
  let end = Number.NEGATIVE_INFINITY;
  for (const [a, b] of s) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

export interface DeclaredPlan {
  rows: PlanComponent[];
  pages: Array<
    Pick<PlanPage, "path" | "kind" | "components" | "instances"> & {
      sections: PlanSection[];
      coverage: PageCoverage | null;
    }
  >;
}

/**
 * The rows and pages of a plan made of the pages' declared sections. Pages keep their order; a row's selector and
 * its `liveType` are its first section's on the first page that renders it.
 */
export function declaredPlan(input: readonly DeclaredPageInput[]): DeclaredPlan {
  type Member = { page: number; s: DeclaredSection; kind: SectionKind; viewports: string[] };
  const groups = new Map<string, Member[]>();
  const perPage: Array<Array<Member & { port: string; inside?: string }>> = [];

  for (const [pi, page] of input.entries()) {
    const ids = [...new Set(page.views.flatMap((v) => v.sections.map((s) => s.id)))];
    // Page order is the first view's; a section only another view renders goes where that view puts it.
    const order = page.views.flatMap((v) => v.sections.map((s) => s.id));
    ids.sort((a, b) => order.indexOf(a) - order.indexOf(b));
    const mine: Array<Member & { port: string; inside?: string }> = [];
    for (const id of ids) {
      const seen = page.views.flatMap((v) => {
        const s = v.sections.find((x) => x.id === id);
        return s ? [{ v, s, kind: kindIn(s) }] : [];
      });
      const kinds = seen.map((x) => x.kind);
      const kind = ORDER.find((k) => kinds.includes(k)) ?? "hidden";
      const first = seen.find((x) => x.kind === kind) ?? seen[0];
      if (!first) continue;
      const shown = seen.filter((x) => x.kind === "visual").map((x) => x.v.viewport);
      mine.push({
        page: pi,
        s: first.s,
        kind,
        viewports: kind === "visual" && shown.length < page.views.length ? shown : [],
        port: portOf(first.s),
      });
    }
    // The same element twice, or one inside another: the outer one is the row.
    for (const m of mine) {
      if (m.kind !== "visual" || !m.s.elements[0]) continue;
      const outer = mine.find(
        (o) =>
          o !== m &&
          o.kind === "visual" &&
          !o.inside &&
          o.s.elements.some((k) => within(m.s.elements[0] as string, k)) &&
          // Of two sections on the very same element, the first one listed is the row.
          (o.s.elements[0] !== m.s.elements[0] || mine.indexOf(o) < mine.indexOf(m)),
      );
      if (outer) m.inside = outer.s.id;
    }
    for (const m of mine) {
      if ((m.kind === "visual" || m.kind === "unmatched") && !m.inside)
        groups.set(m.port, [...(groups.get(m.port) ?? []), m]);
    }
    perPage.push(mine);
  }

  // Names: the store's own, the same across runs; a port several sections share is named by its component unless
  // it is a layout, whose component says nothing.
  const slug = (s: string) =>
    s
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "");
  const used = new Set<string>();
  const nameOf = new Map<string, string>();
  for (const [port, ms] of groups) {
    const first = ms[0] as Member;
    const names = [...new Set(ms.map((m) => m.s.name))];
    let name =
      names.length === 1 || first.s.container || first.s.slot
        ? first.s.name
        : slug(first.s.component) || first.s.name;
    for (let n = 2; used.has(name); n++) name = `${names[0]}-${n}`;
    used.add(name);
    nameOf.set(port, name);
  }

  // The store's shell is the header (or footer) most pages have. Another one, of a landing page or a blog, is that
  // page's row: a global row is ported alone, before everything else, and counts on every page.
  const pagesOf = (ms: Member[]) => new Set(ms.map((m) => m.page)).size;
  const shell = new Map<string, number>();
  for (const ms of groups.values()) {
    const slot = ms[0]?.s.slot;
    if (slot) shell.set(slot, Math.max(shell.get(slot) ?? 0, pagesOf(ms)));
  }

  const rows: PlanComponent[] = [...groups].map(([port, ms]) => {
    const first = ms.find((m) => m.s.selector) ?? (ms[0] as Member);
    const ids = [...new Set(ms.map((m) => m.s.id))];
    const parts = new Map<string, NonNullable<PlanComponent["parts"]>[number]>();
    for (const m of ms)
      for (const p of m.s.parts) {
        const k = `${p.role}|${p.id}`;
        if (!parts.has(k))
          parts.set(k, { role: p.role, id: p.id, ...(p.selector ? { selector: p.selector } : {}) });
      }
    const pages = pagesOf(ms);
    const name = nameOf.get(port) as string;
    const unmatched = ms.every((m) => m.kind === "unmatched");
    return {
      name,
      role: first.s.slot ?? name,
      scope: first.s.slot && pages === shell.get(first.s.slot) ? "global" : "page",
      origin: "live-only",
      status: "pending",
      file: null,
      selector: unmatched ? null : (first.s.selector ?? null),
      liveType: ids[0] as string,
      ...(ids.length > 1 ? { aliases: ids.slice(1) } : {}),
      nameFrom: "manifest",
      pages,
      ...(parts.size ? { parts: [...parts.values()] } : {}),
      ...(unmatched ? { unmatched: true as const } : {}),
      reference: null,
      verified: null,
    };
  });

  const pages = input.map((page, pi) => {
    const mine = perPage[pi] ?? [];
    const rowOf = (m: (typeof mine)[number]): string | undefined => {
      if (m.inside) {
        const outer = mine.find((o) => o.s.id === m.inside);
        return outer ? nameOf.get(outer.port) : undefined;
      }
      return m.kind === "visual" || m.kind === "unmatched" ? nameOf.get(m.port) : undefined;
    };
    const sections: PlanSection[] = mine.map((m) => {
      const row = rowOf(m);
      return {
        id: m.s.id,
        kind: m.kind,
        ...(row ? { row } : {}),
        ...(m.viewports.length ? { viewports: m.viewports } : {}),
      };
    });
    const components = [...new Set(sections.flatMap((s) => (s.row ? [s.row] : [])))];
    const counts = new Map<string, number>();
    for (const m of mine)
      if (!m.inside && (m.kind === "visual" || m.kind === "unmatched")) {
        const r = nameOf.get(m.port) as string;
        counts.set(r, (counts.get(r) ?? 0) + 1);
      }
    const many = [...counts].filter(([, n]) => n > 1);
    return {
      path: page.path,
      kind: page.kind,
      components,
      ...(many.length ? { instances: Object.fromEntries(many) } : {}),
      sections,
      // Each row by the section it ports here: the header's selector on the first page may name another element
      // on this one, its section does not.
      coverage: pageCoverage(
        page,
        sections.flatMap((x) =>
          x.row && !rows.find((r) => r.name === x.row)?.unmatched ? [{ section: x.id }] : [],
        ),
      ),
    };
  });
  return { rows, pages };
}

/**
 * How much of a page a plan's rows hold, whatever made the plan: a visual section is held when the element of a
 * row on the page is its element or holds it (a menu inside the header holds no section; the header does), and the
 * height is the share of the page the rows' elements cover, per viewport read with geometry. `selectors`: the rows
 * of the page that have one. Null when the page has no visual section: nothing to divide is not a page fully planned.
 */
export function pageCoverage(
  page: DeclaredPageInput,
  /** The page's rows: by selector, or by the section of the page a row ports. */
  selectors: ReadonlyArray<string | { section: string }>,
): PageCoverage | null {
  const ids = [...new Set(page.views.flatMap((v) => v.sections.map((s) => s.id)))];
  const visual = ids.filter((id) =>
    page.views.some((v) => {
      const s = v.sections.find((x) => x.id === id);
      return s && (kindIn(s) === "visual" || kindIn(s) === "unmatched");
    }),
  );
  if (!visual.length) return null;
  const where = (v: DeclaredView, sel: string | { section: string }) => {
    const s = v.sections.find((x) =>
      typeof sel === "string" ? x.selector === sel : x.id === sel.section,
    );
    if (s?.elements[0]) return { key: s.elements[0], box: s.box };
    return typeof sel === "string" ? v.located?.[sel] : undefined;
  };
  const held = new Set<string>();
  const height: Record<string, number> = {};
  for (const v of page.views) {
    // A section inside another one's element is part of it (`declaredPlan` folds it the same way).
    const top = v.sections.filter(
      (s) =>
        s.elements[0] &&
        !v.sections.some(
          (o) =>
            o !== s &&
            o.elements[0] &&
            o.elements[0] !== s.elements[0] &&
            within(s.elements[0] as string, o.elements[0]),
        ),
    );
    // A row whose element holds several sections is a container the detector took for a component (the store's
    // whole app for a "banner"): it ports none of them, and its height is no one's.
    const rows = selectors
      .map((sel) => where(v, sel))
      .filter(
        (r) =>
          r?.key && top.filter((s) => within(s.elements[0] as string, r.key as string)).length <= 1,
      );
    for (const s of top)
      if (rows.some((r) => within(s.elements[0] as string, r?.key as string))) held.add(s.id);
    if (!v.height || v.height <= 0) continue;
    // A row whose box was not read leaves this viewport unmeasured: a share of unknowns is no share.
    if (rows.some((r) => r?.box === undefined)) continue;
    const spans = rows.flatMap((r) =>
      r?.box ? [[r.box.y, r.box.y + r.box.height] as [number, number]] : [],
    );
    height[v.viewport] = Math.round((covered(spans, v.height) / v.height) * 1000) / 1000;
  }
  const inRows = visual.filter((id) => held.has(id));
  const missing = visual.filter((id) => !held.has(id));
  return {
    sections: { visual: visual.length, inRows: inRows.length },
    ...(Object.keys(height).length ? { height } : {}),
    ...(missing.length ? { missing } : {}),
  };
}
