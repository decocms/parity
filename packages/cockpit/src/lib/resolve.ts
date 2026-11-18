/**
 * Which plan component a click landed in. Pure over a minimal element shape, so it runs on a
 * real iframe `Element` in the browser and on a hand-built tree in the tests.
 *
 * Order matters. The page's own statement of what a section is (`data-section`,
 * `data-manifest-key` → the plan's `liveType`) beats a selector guess: the captured selector is a
 * heuristic that can match a whole page or a 100x10 link, the attribute is the framework saying
 * so. Then the DEEPEST ancestor that matches a component selector — a banner inside a page
 * wrapper must resolve to the banner, not the wrapper. A click outside every component resolves to
 * null: a task with no component is honest, one pinned to the wrong card sends an agent to fix
 * something else.
 */
export interface ElLike {
  parentElement: ElLike | null;
  getAttribute(name: string): string | null;
  matches(selector: string): boolean;
}

export interface LibraryComponent {
  name: string;
  liveType?: string | null;
  selector?: string | null;
  /** Pages the component appears on; empty/absent = unknown, so it is not filtered out. */
  pages?: string[];
}

export interface Resolved {
  component: string;
  by: "section" | "selector";
}

const SECTION_ATTRS = ["data-section", "data-manifest-key"];

/** `site/sections/Redesign/RedesignHeader.tsx` -> `Redesign/RedesignHeader`: how the plan names a section it found by its manifest key. */
const nameOfKey = (key: string) => key.replace(/^.*?\/sections\//, "").replace(/\.(tsx|ts|jsx|js)$/, "");

const safeMatches = (el: ElLike, selector: string) => {
  try {
    return el.matches(selector);
  } catch {
    return false; // a stored selector the browser rejects is no match, not a crash
  }
};

export function resolveComponent(
  el: ElLike | null,
  components: LibraryComponent[],
  page?: string,
): Resolved | null {
  if (!el) return null;
  const here = components.filter((c) => !page || !c.pages?.length || c.pages.includes(page));

  // 1. The nearest declared section whose type the plan knows.
  for (let a: ElLike | null = el; a; a = a.parentElement) {
    for (const attr of SECTION_ATTRS) {
      const key = a.getAttribute(attr);
      if (!key) continue;
      const hit =
        here.find((c) => c.liveType === key) ??
        here.find((c) => c.name === key || c.name === nameOfKey(key));
      if (hit) return { component: hit.name, by: "section" };
    }
  }

  // 2. The deepest ancestor-or-self that a component selector matches.
  for (let a: ElLike | null = el; a; a = a.parentElement) {
    const hit = here.find((c) => c.selector && safeMatches(a as ElLike, c.selector));
    if (hit) return { component: hit.name, by: "selector" };
  }
  return null;
}
