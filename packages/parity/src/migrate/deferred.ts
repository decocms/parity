/**
 * Deferred (lazy) content: resolve it BEFORE a page is inventoried.
 *
 * Several stacks ship a placeholder per below-the-fold section and fill it in
 * after load — htmx `hx-get` with `hx-trigger="intersect"` / `revealed` /
 * `load` is the one this was built against (deco's `Lazy` wrapper). An
 * inventory taken from the first paint lists the placeholders, or nothing, and
 * a plan built from it reads as complete while describing a fraction of the
 * page. Two ways to get the real markup, tried in this order:
 *
 *   1. let the page do it — scroll each pending placeholder into view (what a
 *      visitor does) and wait, within a budget;
 *   2. request the placeholder's own `hx-get` URL and swap the response in,
 *      the way htmx would have. Follows nested deferrals, depth-capped.
 *
 * Whatever is still pending afterwards is REPORTED, never dropped: the report
 * says how many placeholders were found, how each was resolved, and which were
 * not, so a partial inventory cannot be mistaken for a full one.
 *
 * Everything that needs a browser is a thin function at the bottom; the
 * decisions (is this trigger deferred, what is the section markup, what is the
 * report) are pure and unit-tested.
 */

import * as cheerio from "cheerio";
import type { Page } from "playwright";
import { browserFetchText } from "./browser-fetch.ts";

/**
 * htmx events that fire without a user action: `intersect` and `revealed`
 * when the element scrolls into view, `load` on page load. Everything else
 * (`click` — also htmx's default when `hx-trigger` is absent —, `submit`,
 * `change`, `every 2s` polling) waits for a person or a timer, and fetching
 * those would trigger an action the visitor never took.
 *
 * A source string rather than a RegExp: the same pattern is handed to
 * `page.evaluate` (here and in the component detector), because code running
 * in the page cannot import this module. One definition, so what the page
 * treats as deferred and what the tests pin cannot drift apart.
 */
export const DEFERRED_TRIGGER_SRC = "(^|,)\\s*(intersect|revealed|load)(?=[\\s\\[,]|$)";

export function isDeferredTrigger(trigger: string | null | undefined): boolean {
  if (!trigger) return false;
  return new RegExp(DEFERRED_TRIGGER_SRC, "i").test(trigger);
}

/** A placeholder still waiting for its content, as read from the page. */
interface Placeholder {
  id: number;
  /** The `hx-get` value, exactly as written (usually relative). */
  url: string;
  trigger: string;
  /** `hx-target`, or null (htmx default: the element itself). */
  target: string | null;
  /** `hx-swap`, or null (htmx default: innerHTML). */
  swap: string | null;
  /** 0 for content on the page at load; +1 per level of fetched-in nesting. */
  depth: number;
  /** A short selector for the report. */
  selector: string;
}

interface UnresolvedPlaceholder {
  selector: string;
  url: string;
  reason: string;
}

/**
 * What resolution did to one page. `complete` is derived, not a free field:
 * it is true only when nothing is left pending, so a reader (or the plan) never
 * has to infer "all of it resolved" from an empty list.
 */
export interface DeferralReport {
  /** Placeholders seen, nested ones included. 0 = the page has no deferred content. */
  found: number;
  resolvedByScroll: number;
  resolvedByFetch: number;
  unresolved: UnresolvedPlaceholder[];
  complete: boolean;
}

/**
 * The markup a deferred section is made of, out of a `/deco/render`-style
 * response. Those answer with a whole document whose `<body>` holds the
 * section (wrapped in its lazy container); a bare fragment parses the same way.
 * Scripts are dropped: an injected `<script>` would not run anyway, and the
 * evidence folder is read by porters, not executed.
 */
export function sectionMarkupFromRender(response: string): string | null {
  const $ = cheerio.load(response);
  $("script").remove();
  const html = $("body").html()?.trim() ?? "";
  return html.length > 0 ? html : null;
}

/** Strip the markers this module puts on the live DOM, so they never reach a component's evidence. */
export function stripParityMarkers(html: string): string {
  return html.replace(/ data-parity-(?:dfr-id|dfr-depth|dfr-next|deferred)="[^"]*"/g, "");
}

export interface ResolveOptions {
  /** How long to keep nudging placeholders into view before falling back to fetch. */
  budgetMs?: number;
  /** Nesting levels followed when fetching (a deferred section may hold deferred sections). */
  maxDepth?: number;
  /** Hard cap on requests per page. */
  maxFetches?: number;
}

const DEFAULTS = { budgetMs: 10_000, maxDepth: 3, maxFetches: 60 } as const;

/**
 * Resolve every deferred placeholder on `page`. `settle` is the caller's own
 * page-settling pass (for `capture`, the full-page scroll) and runs once with
 * tracking already on, so placeholders it resolves are counted as resolved by
 * scroll rather than by us.
 */
export async function resolveDeferredContent(
  page: Page,
  settle: () => Promise<unknown>,
  opts: ResolveOptions = {},
): Promise<DeferralReport> {
  const { budgetMs, maxDepth, maxFetches } = { ...DEFAULTS, ...opts };
  const seen = new Set<number>();
  const fetched = new Set<number>();
  const failed = new Map<number, UnresolvedPlaceholder>();
  const scan = async () => {
    const list = await pendingPlaceholders(page);
    for (const p of list) seen.add(p.id);
    return list;
  };

  // Observer first (a no-op when `trackDeferredFromStart` already installed it),
  // then a first look: the look is what marks each placeholder.
  await trackDeferred(page);
  await scan();
  // Runs even when nothing is pending yet: a placeholder can appear only after
  // scroll or hydration (a nested deferral, a loader that mounts late).
  await settle().catch(() => undefined);
  let pending = await scan();

  // 1. Let the page do it. A placeholder the full-page scroll skipped (the page
  // grew under it) is brought into view directly, which is what fires an
  // `intersect` observer.
  const deadline = Date.now() + budgetMs;
  while (pending.length > 0 && Date.now() < deadline) {
    await nudgeIntoView(
      page,
      pending.map((p) => p.id),
    );
    await page.waitForTimeout(600).catch(() => undefined);
    pending = await scan();
  }

  // 2. Ask for it ourselves. Passes, not recursion: an injection can bring new
  // placeholders (depth + 1), which the next pass's re-scan picks up.
  const origin = new URL(page.url()).origin;
  let requests = 0;
  const fetchOne = async (p: Placeholder): Promise<string | null> => {
    if (p.depth >= maxDepth) return `nesting deeper than ${maxDepth} levels`;
    if (requests >= maxFetches) return `request cap (${maxFetches}) reached`;
    let abs: URL;
    try {
      abs = new URL(p.url, page.url());
    } catch {
      return "hx-get is not a valid URL";
    }
    // A section from another origin is not "the page's own content": the
    // browser's loader would fetch it, but a node-side fallback request to an
    // arbitrary host is not something a capture should do on its own.
    if (abs.origin !== origin) return "hx-get points at another origin; not requested";
    // The page may have resolved it since the last scan; do not request what is already there.
    if (!(await isStillPending(page, p.id))) return null;
    requests++;
    const response = await browserFetchText(page, abs.toString());
    if (response === null) return "request failed (non-2xx or blocked)";
    const markup = sectionMarkupFromRender(response);
    if (!markup) return "response had no markup";
    const swapped = await injectSection(page, p, markup);
    // The page's own loader got there while we were requesting: not a failure,
    // and not ours to count as fetched. It is the page's, and falls out as
    // resolved-by-scroll (it left the DOM without us).
    if (swapped === "gone") return null;
    if (swapped === "unsupported")
      return "swap target not found, or an hx-swap mode other than innerHTML/outerHTML";
    fetched.add(p.id);
    return null;
  };
  for (let pass = 0; pass <= maxDepth && pending.length > 0; pass++) {
    for (const p of pending) {
      const why = await fetchOne(p);
      if (why) failed.set(p.id, { selector: p.selector, url: p.url, reason: why });
    }
    pending = (await scan()).filter((p) => !failed.has(p.id));
  }
  for (const p of pending) {
    failed.set(p.id, {
      selector: p.selector,
      url: p.url,
      reason: `still pending after ${maxDepth + 1} passes`,
    });
  }

  const unresolved = [...failed.values()];
  // Swapped in by the page before our first look (see `installObserver`).
  const early = await page
    .evaluate(() => (window as unknown as { __parityDfrEarly?: number }).__parityDfrEarly ?? 0)
    .catch(() => 0);
  return {
    found: seen.size + early,
    resolvedByFetch: fetched.size,
    // Whatever left the DOM without us fetching it was resolved by the page.
    resolvedByScroll: Math.max(0, seen.size - fetched.size - unresolved.length) + early,
    unresolved,
    complete: unresolved.length === 0,
  };
}

// ── browser side ─────────────────────────────────────────────────────────
// Everything below runs through `page.evaluate`. Named `function`s only inside
// the evaluated bodies — see the `__name` note in engine/collect.ts.

/**
 * The observer, as a function of the trigger pattern so it can run either as an
 * init script (before the page's own scripts) or late (idempotent).
 *
 * htmx swaps by inserting the new nodes and removing the old ones. When a
 * removed subtree held a deferred placeholder, what was added next to it in the
 * same parent is that placeholder's content, and is labelled `rendered`.
 * Matching on the attributes (not on a mark we put there first) is what lets it
 * catch a section the page's loader filled in BEFORE the capture's first look:
 * on a real site three of eleven were already swapped by then. Those are
 * counted in `__parityDfrEarly` so the report's totals include them.
 */
function installObserver(src: string): void {
  const w = window as unknown as {
    __parityDfr?: boolean;
    __parityDfrEarly?: number;
    __parityDfrObserver?: MutationObserver;
  };
  if (w.__parityDfr) return;
  w.__parityDfr = true;
  w.__parityDfrEarly = 0;
  const re = new RegExp(src, "i");
  function isPending(e: Element): boolean {
    const hasGet = e.hasAttribute("hx-get") || e.hasAttribute("data-hx-get");
    return (
      hasGet && re.test(e.getAttribute("hx-trigger") ?? e.getAttribute("data-hx-trigger") ?? "")
    );
  }
  function pendingIn(n: Node): Element[] {
    if (n.nodeType !== 1) return [];
    const e = n as Element;
    const out = Array.from(e.querySelectorAll("[hx-get],[data-hx-get]")).filter(isPending);
    if (isPending(e)) out.push(e);
    return out;
  }
  // Kept on window so a harness that reuses one document can disconnect it.
  const observer = new MutationObserver((records) => {
    const parents = new Set<Node>();
    for (const r of records) {
      for (const n of Array.from(r.removedNodes)) {
        const hits = pendingIn(n);
        if (hits.length === 0) continue;
        parents.add(r.target);
        // Ours are marked and counted by the scan; only the unmarked ones are "early".
        for (const h of hits)
          if (!h.hasAttribute("data-parity-dfr-id"))
            w.__parityDfrEarly = (w.__parityDfrEarly ?? 0) + 1;
      }
    }
    if (parents.size === 0) return;
    for (const r of records) {
      if (!parents.has(r.target)) continue;
      for (const n of Array.from(r.addedNodes)) {
        if (n.nodeType === 1 && !(n as Element).hasAttribute("data-parity-deferred"))
          (n as Element).setAttribute("data-parity-deferred", "rendered");
      }
    }
  });
  observer.observe(document, { childList: true, subtree: true });
  w.__parityDfrObserver = observer;
}

/**
 * Start labelling deferred swaps from the first byte of the next navigation.
 * Call before `page.goto`; without it the observer starts at the first
 * `resolveDeferredContent`, and sections swapped before that go unlabelled.
 */
export async function trackDeferredFromStart(page: Page): Promise<void> {
  await page.addInitScript(installObserver, DEFERRED_TRIGGER_SRC).catch(() => undefined);
}

/** Install the observer now if `trackDeferredFromStart` did not (idempotent). */
async function trackDeferred(page: Page): Promise<void> {
  await page.evaluate(installObserver, DEFERRED_TRIGGER_SRC).catch(() => undefined);
}

/** Pending placeholders now (connected, deferred trigger). Marks new ones with an id. */
async function pendingPlaceholders(page: Page): Promise<Placeholder[]> {
  return page
    .evaluate((src: string) => {
      const re = new RegExp(src, "i");
      const root = document.documentElement;
      let next = Number(root.getAttribute("data-parity-dfr-next") ?? "1");
      function pathOf(el: Element): string {
        const parts: string[] = [];
        let node: Element | null = el;
        for (let d = 0; node && node.nodeType === 1 && d < 4; d++) {
          if (node.id) {
            parts.unshift(`#${CSS.escape(node.id)}`);
            break;
          }
          const parent: Element | null = node.parentElement;
          let sel = node.tagName.toLowerCase();
          if (parent) {
            const same = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
            if (same.length > 1) sel += `:nth-of-type(${same.indexOf(node) + 1})`;
          }
          parts.unshift(sel);
          node = parent;
        }
        return parts.join(" > ");
      }
      const out: Placeholder[] = [];
      for (const el of Array.from(document.querySelectorAll("[hx-get],[data-hx-get]"))) {
        const trigger = el.getAttribute("hx-trigger") ?? el.getAttribute("data-hx-trigger") ?? "";
        if (!re.test(trigger)) continue;
        let id = el.getAttribute("data-parity-dfr-id");
        if (!id) {
          id = String(next++);
          el.setAttribute("data-parity-dfr-id", id);
        }
        const holder = el.closest("[data-parity-dfr-depth]");
        const target = el.getAttribute("hx-target") ?? el.getAttribute("data-hx-target");
        // The report names the thing that is missing — the swap target (usually
        // the section shell) — not the inner spinner div.
        let shell: Element | null = el;
        if (target?.startsWith("closest ")) {
          try {
            shell = el.closest(target.slice(8).trim()) ?? el;
          } catch {
            shell = el;
          }
        }
        out.push({
          id: Number(id),
          url: el.getAttribute("hx-get") ?? el.getAttribute("data-hx-get") ?? "",
          trigger,
          target,
          swap: el.getAttribute("hx-swap") ?? el.getAttribute("data-hx-swap"),
          depth: holder ? Number(holder.getAttribute("data-parity-dfr-depth") ?? "0") : 0,
          selector: pathOf(shell),
        });
      }
      root.setAttribute("data-parity-dfr-next", String(next));
      return out;
    }, DEFERRED_TRIGGER_SRC)
    .catch(() => []);
}

async function isStillPending(page: Page, id: number): Promise<boolean> {
  return page
    .evaluate((n: number) => document.querySelector(`[data-parity-dfr-id="${n}"]`) !== null, id)
    .catch(() => true);
}

async function nudgeIntoView(page: Page, ids: number[]): Promise<void> {
  await page
    .evaluate(async (list: number[]) => {
      for (const id of list) {
        const el = document.querySelector(`[data-parity-dfr-id="${id}"]`);
        if (!el) continue;
        el.scrollIntoView({ block: "center" });
        await new Promise<void>((r) => setTimeout(r, 250));
      }
    }, ids)
    .catch(() => undefined);
}

/**
 * Swap `markup` in where htmx would have put it: `hx-target` (default: the
 * element) and `hx-swap` (default: innerHTML; `outerHTML` replaces the target).
 * The new roots are labelled `fetched`, with their nesting depth, so the
 * detector can say how each component was obtained.
 */
async function injectSection(
  page: Page,
  p: Placeholder,
  markup: string,
): Promise<"ok" | "gone" | "unsupported"> {
  return page
    .evaluate(
      (a: {
        id: number;
        target: string | null;
        swap: string | null;
        markup: string;
        depth: number;
      }) => {
        const el = document.querySelector(`[data-parity-dfr-id="${a.id}"]`);
        if (!el) return "gone" as const;
        const mode0 = (a.swap ?? "innerHTML").trim().split(/\s+/)[0];
        if (mode0 !== "outerHTML" && mode0 !== "innerHTML") return "unsupported" as const;
        let target: Element | null = el;
        const t = (a.target ?? "").trim();
        try {
          if (t.startsWith("closest ")) target = el.closest(t.slice(8).trim());
          else if (t.startsWith("find ")) target = el.querySelector(t.slice(5).trim());
          else if (t && t !== "this" && !/^(next|previous)\b/.test(t))
            target = document.querySelector(t);
        } catch {
          target = null;
        }
        if (!target) return "unsupported" as const;
        const tpl = document.createElement("template");
        tpl.innerHTML = a.markup;
        const roots = Array.from(tpl.content.children);
        for (const r of roots) {
          r.setAttribute("data-parity-deferred", "fetched");
          r.setAttribute("data-parity-dfr-depth", String(a.depth + 1));
        }
        if (mode0 === "outerHTML") target.replaceWith(...Array.from(tpl.content.childNodes));
        else target.replaceChildren(...Array.from(tpl.content.childNodes));
        return "ok" as const;
      },
      { id: p.id, target: p.target, swap: p.swap, markup, depth: p.depth },
    )
    .catch(() => "unsupported" as const);
}
