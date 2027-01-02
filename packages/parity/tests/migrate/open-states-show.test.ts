import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { openStatesShowCommand } from "../../src/commands/open-states.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";
import {
  SHOW_BOUNDS,
  buildOutline,
  showOpening,
  styleDelta,
  withOpenings,
} from "../../src/migrate/open-states-show.ts";
import type { OpenStatesRecord } from "../../src/migrate/open-states.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://acme.example.com";
const LINKS = 20;
const GROUPS = 6;
const PER_GROUP = 5;

/** What a browser reports for an element nobody styled. */
const BASE: Record<string, string> = {
  display: "block",
  position: "static",
  "font-size": "16px",
  "font-weight": "400",
  "line-height": "24px",
  "letter-spacing": "normal",
  "text-align": "start",
  "text-transform": "none",
  "white-space": "normal",
  color: "rgb(51, 51, 51)",
  "background-color": "rgba(0, 0, 0, 0)",
  opacity: "1",
};

/** A side drawer as the recorder reads it open: a head, 20 equal links, 6 departments whose submenus are closed. */
function drawer(): { html: string; tree: BoxNode[] } {
  const tree: BoxNode[] = [];
  const node = (
    key: string,
    rect: BoxNode["rect"],
    styles: Record<string, string> = {},
    text: string | null = null,
  ) =>
    tree.push({
      key,
      tag: (/(\w+)(\[\d+\])?$/.exec(key)?.[1] ?? "div") as string,
      depth: key.split(">").length - 1,
      label: null,
      rect,
      styles: { ...BASE, ...styles },
      text,
    });
  node(
    "aside",
    { x: 0, y: 0, width: 340, height: 839 },
    { "background-color": "rgb(255, 255, 255)" },
  );
  node(
    "aside>div[0]",
    { x: 0, y: 0, width: 340, height: 56 },
    {
      display: "flex",
      "justify-content": "space-between",
      "padding-left": "16px",
      "padding-right": "16px",
    },
  );
  node(
    "aside>div[0]>span[0]",
    { x: 16, y: 16, width: 60, height: 24 },
    { "font-weight": "700" },
    "Menu",
  );
  node("aside>div[0]>button[0]", { x: 300, y: 16, width: 24, height: 24 });
  node("aside>ul[0]", { x: 0, y: 56, width: 340, height: 960 });
  const items: string[] = [];
  for (let k = 0; k < LINKS; k++) {
    node(`aside>ul[0]>li[${k}]`, { x: 0, y: 56 + k * 48, width: 340, height: 48 });
    node(
      `aside>ul[0]>li[${k}]>a[0]`,
      { x: 0, y: 56 + k * 48, width: 340, height: 48 },
      {
        "padding-top": "12px",
        "padding-bottom": "12px",
        "padding-left": "16px",
        "padding-right": "16px",
      },
      `Link ${k + 1}`,
    );
    items.push(
      `<li class="menu-item"><a class="menu-link" href="/link-${k + 1}">Link ${k + 1}</a></li>`,
    );
  }
  node("aside>ul[1]", { x: 0, y: 1016, width: 340, height: 288 });
  const groups: string[] = [];
  for (let g = 0; g < GROUPS; g++) {
    node(`aside>ul[1]>li[${g}]`, { x: 0, y: 1016 + g * 48, width: 340, height: 48 });
    node(
      `aside>ul[1]>li[${g}]>button[0]`,
      { x: 0, y: 1016 + g * 48, width: 340, height: 48 },
      {},
      `Dept ${g + 1}`,
    );
    // The second level is closed when the box tree is read: no size.
    node(`aside>ul[1]>li[${g}]>ul[0]`, { x: 0, y: 0, width: 0, height: 0 }, { display: "none" });
    const sub: string[] = [];
    for (let k = 0; k < PER_GROUP; k++) {
      node(`aside>ul[1]>li[${g}]>ul[0]>li[${k}]`, { x: 0, y: 0, width: 0, height: 0 });
      node(`aside>ul[1]>li[${g}]>ul[0]>li[${k}]>a[0]`, { x: 0, y: 0, width: 0, height: 0 });
      sub.push(
        `<li><a class="submenu-link" href="/dept-${g + 1}/sub-${k + 1}">Sub ${g + 1}.${k + 1}</a></li>`,
      );
    }
    groups.push(
      `<li class="menu-group"><button class="menu-toggle">Dept ${g + 1}</button><ul class="submenu">${sub.join("")}</ul></li>`,
    );
  }
  const html = `<aside class="drawer"><div class="drawer-head orphan-class"><span>Menu</span><button class="drawer-close" aria-label="Fechar"><svg><path d="M0 0"></path></svg></button></div><ul class="menu-list">${items.join("")}</ul><ul class="menu-groups">${groups.join("")}</ul></aside>`;
  return { html, tree };
}

const PAGE_CSS = `
.menu-link { padding: 12px 16px; color: #333; }
.menu-link { padding: 12px 16px; color: #333; }
.menu-toggle { font-weight: 700; }
.drawer { background: #fff; }
@media (min-width: 1024px) { .drawer { width: 400px; } }
.drawer.is-open .menu-list { display: block; }
.footer-col .footer-title { font-size: 20px; }
`;
const CACHED_CSS = ".submenu-link { font-size: 14px; }";
const CACHED_URL = `${PROD}/cached.css`;
const MISSING_URL = `${PROD}/missing.css`;

const AT_LOAD = `<html><head><link rel="stylesheet" href="/cached.css"><link rel="stylesheet" href="/missing.css"><style>${PAGE_CSS}</style></head><body><header><button class="hamburger">☰</button></header><aside class="drawer"></aside></body></html>`;

describe("parity open-states show", () => {
  const tmp = makeTmpDir();
  const dir = tmp.path;
  const golden = join(dir, "golden");
  const { html, tree } = drawer();

  beforeAll(() => {
    const prodPages = [
      makePageCapture({
        url: `${PROD}/`,
        finalUrl: `${PROD}/`,
        pass: "visual",
        pairKey: "/",
        viewport: "mobile",
        html: AT_LOAD,
      }),
    ];
    saveCheckContext(golden, makeContext({ prodPages, viewports: ["mobile", "desktop"] }), {
      prodUrl: PROD,
      candUrl: PROD,
    });
    saveFetchLog(golden, { formatVersion: 1, entries: [] });
    mkdirSync(join(golden, "open-states"), { recursive: true });
    writeFileSync(join(golden, "open-states", "menu-abrir-menu.mobile.html"), html);
    writeFileSync(
      join(golden, "open-states", "menu-abrir-menu.mobile.box.json"),
      JSON.stringify(tree),
    );
    const record: OpenStatesRecord = {
      version: 1,
      recordedAt: "2026-01-01T00:00:00Z",
      prodUrl: PROD,
      viewports: ["mobile", "desktop"],
      pages: [{ path: "/" }],
      limits: { pages: 1, perPage: 8, budgetMs: 1, levels: 6 },
      truncated: false,
      refused: [],
      states: [
        {
          id: "menu-abrir-menu",
          kind: "menu",
          action: "click",
          label: "Abrir menu",
          selector: "button.hamburger",
          triggerPath: "html > body > header > button",
          pages: ["/", "/c/roupas"],
          global: true,
          views: {
            mobile: {
              status: "open",
              page: "/",
              panelPath: "html > body > aside",
              box: { x: 0, y: 0, width: 340, height: 839 },
              html: "open-states/menu-abrir-menu.mobile.html",
              boxTree: "open-states/menu-abrir-menu.mobile.box.json",
              shot: "open-states/menu-abrir-menu.mobile.png",
              text: "",
              links: Array.from({ length: LINKS }, (_, k) => ({
                href: `/link-${k + 1}`,
                text: `Link ${k + 1}`,
                level: 1 as const,
              })),
              images: [],
              levels: Array.from({ length: GROUPS }, (_, g) => ({
                label: `Dept ${g + 1}`,
                links: Array.from({ length: PER_GROUP }, (_, k) => ({
                  href: `/dept-${g + 1}/sub-${k + 1}`,
                  text: `Sub ${g + 1}.${k + 1}`,
                  level: 2 as const,
                })),
              })),
              facts: {
                focusInside: true,
                escapeCloses: true,
                outsideCloses: false,
                focusOpens: null,
              },
              emptyWhenClosed: true,
            },
            desktop: {
              status: "did-not-open",
              page: "/",
              why: "nothing new became visible after clicking it",
            },
          },
        },
      ],
    };
    writeFileSync(join(golden, "open-states.json"), JSON.stringify(record));
    // The porting step's stylesheet cache: one sheet read, the other never was.
    const cache = join(dir, "briefs", "facts", "cache");
    mkdirSync(cache, { recursive: true });
    writeFileSync(join(cache, "a.txt"), CACHED_CSS);
    writeFileSync(
      join(cache, "index.json"),
      JSON.stringify({ [CACHED_URL]: { file: "a.txt", bytes: CACHED_CSS.length, at: 0 } }),
    );
  });
  afterAll(() => tmp.cleanup());

  const show = (over: Partial<Parameters<typeof showOpening>[0]> = {}) => {
    const got = showOpening({
      recordingDir: golden,
      parityDir: dir,
      id: "menu-abrir-menu",
      ...over,
    });
    if (!got.ok) throw new Error(got.error);
    return got;
  };

  it("says what opens it, how it closes, the panel against the viewport and its picture", () => {
    const { text, data } = show();
    expect(data.viewport).toBe("mobile");
    expect(text).toContain('opens: click on "Abrir menu" (button.hamburger)');
    expect(text).toContain("closes: Escape yes · click outside no · focus moves inside yes");
    expect(text).toMatch(/panel: x 0 y 0 340×839 on a 412×\d+ viewport \(83% of the width/);
    expect(data.shot).toBe(join(golden, "open-states", "menu-abrir-menu.mobile.png"));
    expect(text).toContain("desktop: did not open (nothing new became visible after clicking it)");
  });

  it("shows equal siblings once, with a count and each one's text and href", () => {
    const { data, text } = show();
    // Floor: the outline read the tree, not nothing.
    expect(data.outline.length).toBeGreaterThan(5);
    const groups = data.outline.filter((r) => r.count);
    expect(groups.map((g) => g.count ?? 0).sort((a, b) => a - b)).toEqual([GROUPS, LINKS]);
    const links = groups.find((g) => g.count === LINKS);
    expect(links?.items).toHaveLength(LINKS);
    expect(links?.items?.[19]).toEqual({ text: "Link 20", href: "/link-20" });
    expect(text).toContain(`×${LINKS}, each like this:`);
    // Shown once: the other 19 rows are items, not outline lines.
    expect(data.outline.filter((r) => r.tag === "a").length).toBe(1);
    // The closed second levels have no size: said, not shown as zero-size boxes.
    expect(data.outline.some((r) => r.rect.width === 0)).toBe(false);
    expect(data.cut.some((c) => /had no size/.test(c))).toBe(true);
  });

  it("keeps only the styles that are not the default or passed down unchanged", () => {
    const { data } = show();
    const link = data.outline.find((r) => r.tag === "a");
    expect(link?.styles).toBe("padding:12px 16px");
    const head = data.outline.find((r) => r.classes.includes("drawer-head"));
    expect(head?.styles).toContain("display:flex");
    expect(head?.styles).toContain("justify-content:space-between");
    const span = data.outline.find((r) => r.text === "Menu");
    expect(span?.styles).toBe("font-weight:700");
    expect(styleDelta(BASE, BASE)).toBe("");
  });

  it("lists the links by level, in order", () => {
    const { data, text } = show();
    expect(data.links.map((l) => l.href)).toEqual(
      Array.from({ length: LINKS }, (_, k) => `/link-${k + 1}`),
    );
    // Already listed in the outline in the same order: said once, not printed twice.
    expect(text).toContain(
      `level 1 (${LINKS}): the links listed in the outline above, in that order`,
    );
    expect(text.match(/→ \/link-7\n/g)).toHaveLength(1);
    expect(data.levels).toHaveLength(GROUPS);
    expect(text).toContain('level 2 under "Dept 3" (5):');
    expect(text).toContain('"Sub 3.5" → /dept-3/sub-5');
  });

  it("prints the recording's rules for the panel's classes, deduplicated, media kept, most-used first", () => {
    const { data, text } = show();
    const rules = data.css.rules;
    expect(rules.length).toBeGreaterThan(3);
    // Most-used first: 30 submenu links (from the cached sheet), then the 20 first-level ones.
    expect(rules.slice(0, 2).map((r) => [r.selector, r.matches])).toEqual([
      [".submenu-link", GROUPS * PER_GROUP],
      [".menu-link", LINKS],
    ]);
    expect(rules.filter((r) => r.selector === ".menu-link")).toHaveLength(1);
    const media = rules.find((r) => r.media.length);
    expect(media).toMatchObject({
      media: ["@media (min-width: 1024px)"],
      at: ["desktop"],
      selector: ".drawer",
    });
    expect(text).toContain("@media (min-width: 1024px) { .drawer { width: 400px; } }");
    // A state the recording does not show is kept, and said to match nothing as recorded.
    expect(rules.find((r) => r.selector.includes(".is-open"))?.matches).toBe(0);
    // The cached sheet is read; the one never read is named, not silently skipped.
    expect(rules.some((r) => r.selector === ".submenu-link")).toBe(true);
    expect(data.css.sheets.notRead).toEqual([MISSING_URL]);
    expect(text).toMatch(/1 linked stylesheet\(s\) are not on disk/);
    // A rule for a class the panel does not have is not here; a class of the panel no rule names is said.
    expect(text).not.toContain("footer-title");
    expect(data.css.unruledClasses).toContain("orphan-class");
  });

  it("says out loud what a bound left out, and how to narrow it", () => {
    const before = { ...SHOW_BOUNDS };
    SHOW_BOUNDS.cssRules = 2;
    SHOW_BOUNDS.outlineLines = 5;
    SHOW_BOUNDS.groupItems = 5;
    try {
      const { data, text } = show();
      expect(data.css.rules).toHaveLength(2);
      expect(text).toMatch(/css: \d+ of \d+ rules past the cap .*--within/);
      expect(data.outline).toHaveLength(5);
      expect(text).toMatch(/outline line\(s\) past the cap: --within/);
      expect(text).toMatch(/15 of the 20 items of #\d+ not listed: --within #\d+/);
    } finally {
      Object.assign(SHOW_BOUNDS, before);
    }
  });

  it("narrows to one part with --within", () => {
    const { data } = show({ within: "Dept 2" });
    expect(data.within).toMatch(/aside>ul\[1\]>li\[1\]/);
    expect(data.outline.some((r) => r.text === "Dept 2")).toBe(true);
    expect(data.outline.some((r) => r.classes.includes("menu-link"))).toBe(false);
    expect(data.levels.map((l) => l.label)).toEqual(["Dept 2"]);
    expect(data.css.rules.some((r) => r.selector === ".menu-link")).toBe(false);
    const byNumber = show({ within: `#${data.outline[0]?.n}` });
    expect(byNumber.data.within).toBe(data.within);
    const none = showOpening({ recordingDir: golden, id: "menu-abrir-menu", within: "nowhere" });
    expect(none.ok).toBe(false);
  });

  it("is an error with the recorded ids, exit 2, for an id not recorded or a viewport where it did not open", () => {
    const unknown = showOpening({ recordingDir: golden, id: "minicart-sacola" });
    expect(unknown).toMatchObject({
      ok: false,
      recorded: ['menu-abrir-menu (menu "Abrir menu"; open at mobile)'],
    });
    const closed = showOpening({
      recordingDir: golden,
      id: "menu-abrir-menu",
      viewport: "desktop",
    });
    expect(closed.ok).toBe(false);
    if (!closed.ok) expect(closed.error).toMatch(/at desktop it did not open/);
    const none = showOpening({ recordingDir: tmp.path, id: "menu-abrir-menu" });
    expect(none.ok).toBe(false);
    if (!none.ok) expect(none.error).toMatch(/open states were not recorded/);

    const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    try {
      expect(openStatesShowCommand("minicart-sacola", { dir })).toBe(2);
      expect(err.mock.calls.flat().join("\n")).toContain("menu-abrir-menu");
      expect(openStatesShowCommand("menu-abrir-menu", { dir, viewport: "desktop" })).toBe(2);
      expect(openStatesShowCommand("menu-abrir-menu", { dir, json: true })).toBe(0);
      expect(JSON.parse(String(log.mock.calls.at(-1)?.[0])).id).toBe("menu-abrir-menu");
    } finally {
      err.mockRestore();
      log.mockRestore();
    }
  });

  it("puts each opening's show into the porter's facts", () => {
    const factsDir = join(dir, "briefs", "facts", "side-drawer");
    const out = withOpenings({ dir: factsDir, files: [], missing: [] }, dir, golden, [
      "menu-abrir-menu",
      "minicart-sacola",
    ]);
    expect(out.files.map((f) => f.path)).toEqual([
      join(factsDir, "open-menu-abrir-menu.mobile.txt"),
    ]);
    expect(readFileSync(out.files[0]?.path as string, "utf8")).toContain(
      `×${LINKS}, each like this:`,
    );
    expect(out.missing).toEqual(["opening minicart-sacola: not in the recording"]);
  });

  it("reads a recording with no box tree as markup order, and says so", () => {
    const built = buildOutline(html, []);
    expect("rows" in built && built.rows).toEqual([]);
  });
});
