import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type FetchText,
  factsLines,
  imageSize,
  linkGroups,
  mediaAppliesAt,
  parseCss,
  portFacts,
  stylesComponent,
  tree,
} from "../../src/hub/port-facts.ts";
import { porterPrompt } from "../../src/hub/porting.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://acme.example.com";

/** A made-up footer: two columns of links, a newsletter form, an svg logo, a long inline style. */
const footer = (extra: string) => `
<footer class="acme-footer">
  <svg class="logo" aria-label="Acme"><path d="M0 0h10v10z"/></svg>
  <div class="acme-footer__col"><h3>Institucional</h3><ul><li><a href="${PROD}/sobre">Sobre</a></li><li><a href="/lojas">Lojas</a></li></ul></div>
  <div class="acme-footer__col"><h3>Ajuda</h3><ul><li><a href="/trocas">Trocas</a></li></ul></div>
  <form class="acme-news" action="/api/newsletter"><input name="newsletterEmail" placeholder="e-mail"></form>
  <img class="acme-footer__seal" src="/seal.png" alt="selo" width="80" height="40">
  <div style="${"color:red;".repeat(10)}">${extra}</div>
</footer>`;

const page = (extra: string) =>
  `<html><head><link rel="stylesheet" href="/a.css"><link rel="stylesheet" href="/down.css"><style>.acme-news{display:flex}</style><script src="/app.js"></script></head><body><main class="other-section">x</main>${footer(extra)}</body></html>`;

const CSS = `
@font-face { font-family: "Acme Sans"; src: url(/acme.woff2); }
@font-face { font-family: "Unused"; src: url(/unused.woff2); }
.acme-footer { font-family: "Acme Sans", sans-serif; padding: 16px }
.other-section { margin: 0 }
a { color: blue }
.acme-footer__col a:hover, .nope { text-decoration: underline }
@media (min-width: 1024px) { .acme-footer__col { width: 25% } .other-section { width: 1px } }
/* a comment with { braces } */
`;

function fakeFetch(): { fetch: FetchText; calls: string[] } {
  const calls: string[] = [];
  const fetch: FetchText = async (url) => {
    calls.push(url);
    if (url.endsWith("/a.css")) return { text: CSS };
    if (url.endsWith("/app.js"))
      return { text: `function s(e){fetch("/api/newsletter",{body:e.newsletterEmail})}` };
    return { error: "HTTP 503" };
  };
  return { fetch, calls };
}

function recording(dir: string): string {
  const golden = join(dir, "golden");
  mkdirSync(golden, { recursive: true });
  const cap = (viewport: "mobile" | "desktop", extra: string) =>
    makePageCapture({
      url: `${PROD}/`,
      finalUrl: `${PROD}/`,
      viewport,
      pass: "visual",
      pairKey: "/",
      html: page(extra),
    });
  saveCheckContext(
    golden,
    makeContext({ prodPages: [cap("mobile", "só no celular"), cap("desktop", "só no desktop")] }),
    { prodUrl: PROD, candUrl: PROD },
  );
  saveFetchLog(golden, { formatVersion: 1, entries: [] });
  return golden;
}

describe("portFacts", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => tmp.cleanup());

  it("makes both viewports from the recording, keeps the component's rules per media query, and says what it could not read", async () => {
    const { fetch } = fakeFetch();
    const f = await portFacts({
      ...{ dir: tmp.path, component: "Footer", selector: "footer.acme-footer", page: "/" },
      ...{ prodUrl: PROD, goldenDir: recording(tmp.path), fetchText: fetch },
    });
    const names = f.files.map((x) => x.path.split("/").at(-1));
    expect(names).toEqual([
      "tree-mobile.txt",
      "tree-desktop.txt",
      "links.json",
      "images.json",
      "styles.css",
      "code.txt",
    ]);

    const mobile = readFileSync(f.files[0]?.path as string, "utf8");
    const desktop = readFileSync(f.files[1]?.path as string, "utf8");
    expect(mobile).toContain("the recording of /");
    expect(mobile).toContain('"só no celular"');
    expect(desktop).toContain('"só no desktop"');
    expect(mobile).toContain('svg.logo "Acme"');
    expect(mobile).not.toContain("M0 0h10v10z");
    expect(mobile).toContain("style=(100 chars)");

    const css = readFileSync(f.files[4]?.path as string, "utf8");
    expect(css).toContain(".acme-footer { font-family");
    expect(css).toContain(".acme-footer__col a:hover { text-decoration");
    expect(css).toMatch(
      /@media \(min-width: 1024px\) \{ \/\* applies at: desktop \*\/\n\.acme-footer__col \{ width: 25% \}/,
    );
    expect(css).toContain(".acme-news { display:flex }");
    expect(css).toContain('font-family: "Acme Sans"; src');
    // A class of another section, a bare tag reset, a selector of the list that is not the component's, a font nobody uses.
    expect(css).not.toContain("other-section");
    expect(css).not.toContain("a { color: blue }");
    expect(css).not.toContain(".nope");
    expect(css).not.toContain("Unused");
    // The unreachable stylesheet is said, in the file and in the brief line.
    expect(css).toContain(`NOT READ: ${PROD}/down.css — HTTP 503`);
    expect(f.files[4]?.holds).toContain("1 not read");

    const links = JSON.parse(readFileSync(f.files[2]?.path as string, "utf8"));
    expect(links.mobile).toEqual([
      {
        title: "Institucional",
        links: [
          { text: "Sobre", href: "/sobre" },
          { text: "Lojas", href: "/lojas" },
        ],
      },
      { title: "Ajuda", links: [{ text: "Trocas", href: "/trocas" }] },
    ]);
    const imgs = JSON.parse(readFileSync(f.files[3]?.path as string, "utf8"));
    expect(imgs).toEqual(
      [
        {
          url: "/seal.png",
          alt: "selo",
          viewports: ["mobile", "desktop"],
          intrinsic: { width: 80, height: 40, from: "attributes" },
          why: undefined,
        },
      ].map(({ why, ...x }) => x),
    );
    const code = readFileSync(f.files[5]?.path as string, "utf8");
    expect(code).toContain('"newsletterEmail" in https://acme.example.com/app.js');
    // Named relative to itself, never by the hub's own path: a container gets `.parity/` elsewhere.
    expect(code).toMatch(/cached at \.\.\/cache\/[0-9a-f]{16}\.txt/);
    expect(code).not.toContain(tmp.path);

    const lines = factsLines(f);
    expect(lines[1]).toMatch(/^Read these first/);
    expect(lines.filter((l) => l.startsWith("- "))).toHaveLength(6);
  });

  it("downloads the store's stylesheets once per migration, not per component, and retries a failure only later", async () => {
    const { fetch, calls } = fakeFetch();
    const goldenDir = recording(tmp.path);
    let now = 1_000_000;
    const at = {
      dir: tmp.path,
      page: "/",
      prodUrl: PROD,
      goldenDir,
      fetchText: fetch,
      now: () => now,
    };
    await portFacts({ ...at, component: "Footer", selector: "footer.acme-footer" });
    expect(calls.sort()).toEqual([`${PROD}/a.css`, `${PROD}/app.js`, `${PROD}/down.css`]);
    await portFacts({ ...at, component: "Newsletter", selector: "form.acme-news" });
    expect(calls).toHaveLength(3);
    now += 31 * 60_000;
    await portFacts({ ...at, component: "Seal", selector: "img.acme-footer__seal" });
    expect(calls.slice(3)).toEqual([`${PROD}/down.css`]);
    // And for a component whose own facts were made without it: they are not kept as if they were whole.
    now += 31 * 60_000;
    await portFacts({ ...at, component: "Footer", selector: "footer.acme-footer" });
    expect(calls.slice(4)).toEqual([`${PROD}/down.css`]);
  });

  it("reuses the files made from the same inputs", async () => {
    const { fetch, calls } = fakeFetch();
    const at = {
      dir: tmp.path,
      page: "/",
      prodUrl: PROD,
      goldenDir: recording(tmp.path),
      fetchText: fetch,
    };
    const a = await portFacts({ ...at, component: "Footer", selector: "footer.acme-footer" });
    const before = calls.length;
    const b = await portFacts({ ...at, component: "Footer", selector: "footer.acme-footer" });
    expect(b.files).toEqual(a.files);
    expect(calls).toHaveLength(before);
  });

  it("without a recording: the capture's one viewport, the other said with the command that reads it, the stylesheet list read live", async () => {
    const { fetch, calls } = fakeFetch();
    const run = join(tmp.path, "migrate", "acme");
    mkdirSync(run, { recursive: true });
    writeFileSync(
      join(run, "manifest.json"),
      JSON.stringify({ viewport: "mobile", viewports: ["mobile"], url: PROD }),
    );
    const captureFile = join(tmp.path, "briefs", "port-footer.json");
    mkdirSync(join(tmp.path, "briefs"), { recursive: true });
    writeFileSync(
      captureFile,
      JSON.stringify({ selector: "footer.acme-footer", html: footer("x"), paths_are_under: run }),
    );
    const origFetch: FetchText = async (u) => (u === `${PROD}/` ? { text: page("x") } : fetch(u));
    const f = await portFacts({
      dir: tmp.path,
      component: "Footer",
      captureFile,
      page: "/",
      prodUrl: PROD,
      fetchText: origFetch,
    });
    const names = f.files.map((x) => x.path.split("/").at(-1));
    expect(names).toContain("tree-mobile.txt");
    expect(names).not.toContain("tree-desktop.txt");
    expect(readFileSync(f.files[0]?.path as string, "utf8")).toContain("from the capture");
    expect(f.missing.join("\n")).toContain(
      "desktop markup: the capture is mobile only and no recording holds the page: `parity html --url https://acme.example.com/ --viewport desktop`",
    );
    expect(f.files.find((x) => x.path.endsWith("styles.css"))?.holds).toContain(
      "production's served HTML of /, read live",
    );
    expect(calls).toContain(`${PROD}/a.css`);
  });

  it("says why when nothing holds the component, instead of handing over nothing", async () => {
    const f = await portFacts({ dir: tmp.path, component: "Ghost" });
    expect(f.files).toEqual([]);
    expect(f.missing).toHaveLength(3);
    expect(f.missing[0]).toMatch(/^css and scripts: no markup of the component/);
    expect(f.missing.join("\n")).toMatch(
      /mobile markup: neither the recording nor a capture holds this component/,
    );
    expect(existsSync(join(f.dir, "facts.json"))).toBe(true);
  });
});

describe("stylesComponent", () => {
  const classes = new Set(["card", "card__title", "is-open"]);
  const ids = new Set(["main"]);
  it.each([
    [".card", true],
    [".card.is-open", true],
    [".page-home .card__title", true],
    [".card > .card__title:hover", true],
    [".card:not(.other)", true],
    ["#main", true],
    [".card::before", true],
    [".card a:hover", true],
    [".page-home .card__title span", true],
  ])("keeps %s", (sel, want) => expect(stylesComponent(sel, classes, ids)).toBe(want));
  // False positives this must not make: another component's class, a tag reset, a compound with a class it lacks.
  it.each([
    [".other", false],
    ["a", false],
    ["*", false],
    [".card.other", false],
    [".card .other", false],
    ["#elsewhere", false],
    ["[class*=card]", false],
    [".other a", false],
    ["body a", false],
  ])("leaves out %s", (sel, want) => expect(stylesComponent(sel, classes, ids)).toBe(want));
});

describe("mediaAppliesAt", () => {
  it.each([
    ["(min-width: 1024px)", ["desktop"]],
    ["screen and (max-width: 767px)", ["mobile"]],
    ["(min-width: 40em)", ["desktop"]],
    ["(min-width: 300px) and (max-width: 2000px)", ["mobile", "desktop"]],
    ["print", []],
    ["(prefers-reduced-motion: reduce)", null],
  ])("%s → %j", (q, want) => expect(mediaAppliesAt(q)).toEqual(want));
});

describe("parseCss", () => {
  it("reads nested at-rules, strings with braces and comments", () => {
    const n = parseCss(
      `/* } */ .a{content:"}"} @media (x){.b{c:d}} @import url(x.css); @font-face{font-family:A}`,
    );
    expect(n.map((x) => x.kind)).toEqual(["rule", "block", "statement", "raw"]);
    expect(n[0]).toEqual({ kind: "rule", selector: ".a", body: 'content:"}"' });
  });
});

describe("the readable tree and the links", () => {
  it("aliases VTEX IO's repeated app prefix and keeps a legend", () => {
    const p = "vtex-store-footer-2-x-";
    const t = tree(
      `<div class="${p}a"><div class="${p}b"><span class="${p}c">oi</span></div></div>`,
      "test",
    );
    expect(t).toContain(`# $1 = ${p}`);
    expect(t).toContain("div.$1a");
  });

  it("a link outside any list is its own group, with no made-up title", () => {
    expect(linkGroups(`<div><a href="/x">X</a></div>`)).toEqual([
      { title: null, links: [{ text: "X", href: "/x" }] },
    ]);
  });
});

describe("imageSize", () => {
  it("reads PNG, GIF and SVG sizes, and refuses what it does not know", () => {
    const png = Buffer.alloc(24);
    png.writeUInt32BE(0x89504e47, 0);
    png.writeUInt32BE(300, 16);
    png.writeUInt32BE(200, 20);
    expect(imageSize(png)).toEqual({ width: 300, height: 200 });
    const gif = Buffer.from("GIF89a\x10\x00\x08\x00", "latin1");
    expect(imageSize(gif)).toEqual({ width: 16, height: 8 });
    expect(imageSize(Buffer.from('<svg viewBox="0 0 24 12"></svg>'))).toEqual({
      width: 24,
      height: 12,
    });
    expect(imageSize(Buffer.from("not an image"))).toBeNull();
  });
});

describe("the porter's brief", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => tmp.cleanup());

  it("names the files first and never pastes them", async () => {
    const { fetch } = fakeFetch();
    const facts = await portFacts({
      ...{ dir: tmp.path, component: "Footer", selector: "footer.acme-footer", page: "/" },
      ...{ prodUrl: PROD, goldenDir: recording(tmp.path), fetchText: fetch },
    });
    const s = {
      plan: {
        url: PROD,
        components: [
          {
            name: "Footer",
            role: "footer",
            file: null,
            selector: "footer.acme-footer",
            status: "pending",
          },
        ],
        target: { name: "faststore-deco-file" },
        pages: [{ path: "/", kind: "home", components: ["Footer"] }],
        source: { kind: "vtex-io" },
      },
      ...{ state: {}, sourceDir: null, components: [], runs: [] },
    } as never;
    const d = {
      component: "Footer",
      attempt: 1,
      branch: "parity/port-1-footer",
      batch: "parity/port-1",
    };
    const before = porterPrompt(tmp.path, tmp.path, s, d);
    const after = porterPrompt(tmp.path, tmp.path, s, { ...d, facts });
    expect(before).not.toContain("Read these first");
    const at = after.indexOf("Read these first");
    expect(at).toBeGreaterThan(0);
    // Before the conventions, the skill part and the self check: the first thing after the brief's own facts.
    expect(at).toBeLessThan(after.indexOf("Conventions (target repo)"));
    expect(after).toContain(`- ${join(facts.dir, "styles.css")}: production's CSS`);
    expect(after).not.toContain("text-decoration");
    expect(after.length - before.length).toBeLessThan(1500);
  });
});
