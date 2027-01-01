/**
 * The pages of a live-only run whose components were ported under their own names, composed by the hub from what the
 * porters left: each section registered in `.deco/index.ts`, its content saved as a block of its own
 * (`.deco/blocks/<Section>.json`, `<Section>-<page slug>.json` where a page's differs). Porters never write a page:
 * two that did met at the landing, and the pages nobody wrote stayed without a file.
 *
 * What holds:
 *   - What a page file has is never removed, reordered or changed: only the plan's missing sections go in, each at
 *     its place in the plan's order beside those present. So a second run writes the same bytes.
 *   - Except the template's sample: a page file still as the template's copy brought it is nobody's work, and its
 *     sections are not the store's. It is composed anew once there is a section to put in it.
 *   - A component that gives no section (not ported, registered nowhere) is an open item, never a guessed entry.
 *     Composing runs at every slice, so what was missing at one goes in at the next.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { normPath } from "../migrate/coverage.ts";
import { type PlanComponent, type PlanPage, key, loadPlan } from "../migrate/plan.ts";
import {
  type LivePage,
  type OpenItem,
  PAGES_DIR,
  decofileText,
  pageDecofile,
  pageSlug,
  registeredSections,
  routeOf,
} from "../migrate/vtex/decofile.ts";
import {
  CONTENT_OPEN,
  type DecofileOutcome,
  type LiveContentInput,
  liveCapture,
  publishContent,
} from "./content-decofiles.ts";
import { readEvents, readJson } from "./data.ts";
import { targetFile } from "./porting-input.ts";
import { toPort } from "./slices.ts";

/** Said at every run. It does not reopen a closed page: a section may need no content. */
const ALONE = "the page names it with no content";

type Entry = { __resolveType?: unknown };
type Block = Entry & { path?: unknown; sections?: unknown };

/** `src/components/sections/Hero/index.tsx` and `site/sections/Hero.tsx` → `Hero`: a section file's base name. */
export function sectionBase(file: string): string {
  const name = basename(file).replace(/\.[jt]sx?$/, "");
  return name === "index" ? basename(dirname(file)) : name;
}

/** On no page's list: the layout is a block of its own, and an opening shows only once something opens it. */
const offPage = (c: PlanComponent) =>
  c.scope === "global" ||
  /^(header|footer)$/i.test(c.role || c.name) ||
  /^(skipped|vanished)$/.test(c.status) ||
  !!c.opens?.some((o) => o.as !== "part");

interface ComposeInput {
  /** The plan's pages in scope whose components were ported, in the plan's order. */
  pages: PlanPage[];
  components: PlanComponent[];
  /** `.deco/blocks/<name>.json` by `<name>`; undefined = its JSON does not parse. */
  blocks: Record<string, Block | undefined>;
  /** The section keys `.deco/index.ts` registers. */
  registered: Set<string>;
  /** The blocks still as the template's copy brought them. */
  sample: Set<string>;
  /** The file a component landed in, or the one its porter was given. */
  fileOf: (c: PlanComponent) => string;
  head: (page: PlanPage) => LivePage["head"];
  /** Pages an earlier run recorded an open item for. */
  incomplete: Set<string>;
}

function composePages(o: ComposeInput): {
  /** The page blocks to write, by name: only those that change. */
  files: Record<string, Block>;
  written: string[];
  missing: string[];
  open: OpenItem[];
} {
  const blocks = { ...o.blocks };
  const sample = new Set(o.sample);
  const files: Record<string, Block> = {};
  const written: string[] = [];
  const missing: string[] = [];
  const open: OpenItem[] = [];
  const named = new Map(Object.keys(blocks).map((n) => [n.toLowerCase(), n]));
  for (const [name, b] of Object.entries(blocks))
    if (!b)
      open.push({ page: null, at: `${PAGES_DIR}/${name}.json`, what: "its JSON cannot be read" });
  const row = (name: string) =>
    o.components.find((c) => key(c.name) === key(name)) ??
    o.components.find((c) => c.liveName && key(c.liveName) === key(name));
  /** The section an entry renders: its own key, or the one of the saved block it names. */
  const sectionOf = (e: Entry | undefined) => {
    const t = e?.__resolveType;
    const at = typeof t === "string" && !t.includes("/") ? blocks[t]?.__resolveType : t;
    return typeof at === "string" && at.startsWith("site/sections/") ? at : null;
  };
  /** What a page names for the section in `file`: this page's saved content, the section's, or the section alone. */
  const entryFor = (file: string, slug: string): { __resolveType: string } | null => {
    const base = sectionBase(file);
    for (const want of [`${base}-${slug}`, base]) {
      const name = named.get(want.toLowerCase());
      if (name && o.registered.has(sectionOf({ __resolveType: name }) ?? ""))
        return { __resolveType: name };
    }
    const exact = `site/sections/${/(?:^|\/)sections\/(.+)$/.exec(file)?.[1] ?? ""}`;
    const k = o.registered.has(exact)
      ? exact
      : [...o.registered].find((r) => key(sectionBase(r)) === key(base));
    return k ? { __resolveType: k } : null;
  };

  /** Route → the page that composed it: every product of the plan is one route, and one file. */
  const routes = new Map<string, string>();
  for (const page of o.pages) {
    const route = routeOf(page);
    const slug = pageSlug(route);
    const first = routes.get(route);
    const answers = (path: string) =>
      page.kind === "pdp" ? /^\/[:*][^/]*\/p$/.test(path) : normPath(path) === normPath(route);
    const [name, ...twins] = Object.keys(blocks)
      .filter((n) => {
        const b = blocks[n];
        return b?.__resolveType === "page" && typeof b.path === "string" && answers(b.path);
      })
      // A page somebody wrote, before the template's sample of the same path.
      .sort((x, y) => Number(sample.has(x)) - Number(sample.has(y)) || (x < y ? -1 : 1));
    const had = name !== undefined && !sample.has(name) ? blocks[name] : undefined;
    const say = (at: string, what: string) => open.push({ page: page.path, at, what });
    if (twins.length)
      say(
        `${PAGES_DIR}/${name}.json`,
        `the same path is also in ${twins.join(", ")}: keep one file, only one is shown`,
      );
    if (had && !Array.isArray(had.sections)) {
      say(`${PAGES_DIR}/${name}.json`, "its sections are not a list: nothing was added to it");
      missing.push(page.path);
      continue;
    }
    // A closed page with nothing open is a person's or the loop's last word: a section taken out of it stays out.
    if (had && page.status === "done" && !o.incomplete.has(normPath(page.path))) {
      routes.set(route, first ?? page.path);
      written.push(page.path);
      continue;
    }

    const sections = [...((had?.sections as Entry[] | undefined) ?? [])];
    const claimed = new Set<Entry>();
    // Who each entry already there stands for, before anything goes in: the places are relative to all of them.
    const rows = (page.components ?? []).flatMap((n) => {
      const c = row(n);
      if (!c)
        say(`component ${n}`, "the plan has no row for it, so the page has no section for it");
      if (!c || offPage(c)) return [];
      const file = o.fileOf(c);
      const entry = entryFor(file, slug);
      const ids = new Set(
        [file, sectionOf(entry ?? undefined) ?? file].map((f) => key(sectionBase(f))),
      );
      const times = page.instances?.[n] ?? 1;
      const same = sections.filter((e) => ids.has(key(sectionBase(sectionOf(e) ?? ""))));
      const mine = same.filter((e) => !claimed.has(e)).slice(0, times);
      for (const e of mine) claimed.add(e);
      return [{ c, entry, times, mine }];
    });
    let added = 0;
    rows.forEach((r, i) => {
      const at = `component ${r.c.name}`;
      if (!r.mine.length) {
        if (toPort(r.c))
          return say(at, `it is ${r.c.status}: the page renders without it until it is ported`);
        if (!r.entry)
          return say(
            at,
            `no section of .deco/index.ts is its own (${o.fileOf(r.c)}): the page renders without it`,
          );
        const type = r.entry.__resolveType;
        if (sections.some((e) => e.__resolveType === type))
          return say(at, `${type} is on the page already, for another component: it is there once`);
        if (first) return say(at, `it is not on ${first}, whose sections are the ones of ${route}`);
        const before = rows
          .slice(0, i)
          .flatMap((x) => x.mine)
          .at(-1);
        const after = rows.slice(i + 1).find((x) => x.mine.length)?.mine[0];
        const to = before
          ? sections.indexOf(before) + 1
          : after
            ? sections.indexOf(after)
            : sections.length;
        sections.splice(to, 0, r.entry);
        r.mine.push(r.entry);
        added++;
      }
      const bare = r.mine.find(
        (e) => Object.keys(e).length === 1 && sectionOf(e) === e.__resolveType,
      );
      if (bare) say(at, `${ALONE}: ${bare.__resolveType} shows only what it has by default`);
      if (r.mine.length < r.times)
        say(
          at,
          `production shows it ${r.times} times on the page, which names it ${r.mine.length}`,
        );
    });
    if (!rows.some((r) => r.mine.length)) {
      missing.push(page.path);
      continue;
    }
    routes.set(route, first ?? page.path);
    written.push(page.path);
    if (!added) continue;
    let to = name;
    // A free name: two paths can give one slug (`/a/b`, `/a-b`), and a file is never written over.
    for (let n = 1; !to; n++) {
      const free = `pages-${slug}${n > 1 ? `-${n}` : ""}`;
      if (!named.has(free)) to = free;
    }
    named.set(to.toLowerCase(), to);
    files[to] = had
      ? { ...had, sections }
      : pageDecofile(route, o.head(page), sections as Array<{ __resolveType: string }>);
    blocks[to] = files[to];
    // Composed now: another page of the same route must not take it for the template's again.
    sample.delete(to);
  }
  return { files, written, missing, open };
}

/** Composes the pages on the migration branch (`publishContent` records, commits and publishes). */
export function writeComposedPages(a: LiveContentInput): Promise<DecofileOutcome> {
  const { dir, state } = a;
  return publishContent(a, "content: the pages, from the ported components", async (tree) => {
    const at = join(tree.path, PAGES_DIR);
    const index = join(tree.path, ".deco", "index.ts");
    const events = readEvents(dir);
    const copied = events.filter((e) => e.type === "template-end" && e.commit).at(-1)?.commit;
    const blocks: ComposeInput["blocks"] = {};
    const sample = new Set<string>();
    for (const f of existsSync(at) ? readdirSync(at) : []) {
      if (!f.endsWith(".json")) continue;
      const name = f.slice(0, -5);
      const text = readFileSync(join(at, f), "utf8");
      try {
        const json = JSON.parse(text);
        blocks[name] = json && typeof json === "object" ? json : undefined;
      } catch {
        blocks[name] = undefined;
      }
      if (!copied || blocks[name]?.__resolveType !== "page") continue;
      const was = await tree.git("show", `${copied}:${PAGES_DIR}/${f}`);
      if (was.exit === 0 && was.out.trim() === text.trim()) sample.add(name);
    }
    const landed = new Map(
      events.flatMap((e) =>
        e.type === "port-end" && e.step === "land" && e.outcome === "ok" && e.file
          ? [[key(String(e.component)), String(e.file)] as const]
          : [],
      ),
    );
    const target = state.target?.platform ?? state.target?.name ?? null;
    const seen = liveCapture(dir, state).capture?.pages ?? [];
    const made = composePages({
      pages: a.pages,
      components: loadPlan(dir)?.components ?? [],
      blocks,
      registered: existsSync(index) ? registeredSections(readFileSync(index, "utf8")) : new Set(),
      sample,
      fileOf: (c) => landed.get(key(c.name)) ?? targetFile(tree.path, target, c) ?? c.name,
      head: (p) => seen.find((s) => normPath(s.path) === normPath(p.path))?.head,
      incomplete: new Set(
        (readJson<{ items?: OpenItem[] }>(join(dir, CONTENT_OPEN))?.items ?? []).flatMap((i) =>
          typeof i.page === "string" && !i.what.startsWith(ALONE) ? [normPath(i.page)] : [],
        ),
      ),
    });
    for (const [name, json] of Object.entries(made.files)) {
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, `${name}.json`), decofileText(json));
    }
    return {
      ...{ written: made.written, missing: made.missing, open: made.open },
      ...(made.written.length
        ? {}
        : {
            none: `no page could be composed: ${existsSync(index) ? "no component of the pages in scope is ported and registered" : "the target has no .deco/index.ts"} (${made.missing.join(", ") || "none in scope"}); ${CONTENT_OPEN} says why for each`,
          }),
    };
  });
}
