import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { detectFromPage, routeDecoTanstack } from "../../src/intake/detect.ts";
import { intakeGaps } from "../../src/intake/gaps.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { candidateMajor, detectDecoTanstackMajor, tanstackPinDrift } from "../../src/migrate/sources/deco-tanstack.ts";
import { detectSource, getSource } from "../../src/migrate/sources/index.ts";
import { DECO_V8_VERSIONS, getTarget } from "../../src/migrate/targets/index.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function site(files: Record<string, string>): string {
  const dir = makeTmpDir().path;
  for (const [rel, body] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), body);
  }
  return dir;
}
const pkg = (deps: Record<string, string>) => JSON.stringify({ dependencies: deps });

describe("detectDecoTanstackMajor", () => {
  it("reads the declared major of @decocms/blocks (7 and 8) and falls back to the binding", () => {
    expect(detectDecoTanstackMajor(site({ "package.json": pkg({ "@decocms/blocks": "^7.86.0", "@decocms/tanstack": "^7.86.0" }) }))).toBe(7);
    expect(detectDecoTanstackMajor(site({ "package.json": pkg({ "@decocms/blocks": "~8.4.1" }) }))).toBe(8);
    expect(detectDecoTanstackMajor(site({ "package.json": pkg({ "@decocms/tanstack": "^7.1.0" }) }))).toBe(7);
  });

  it("the resolved version beats a floating range", () => {
    const dir = site({
      "package.json": pkg({ "@decocms/blocks": "latest" }),
      "node_modules/@decocms/blocks/package.json": JSON.stringify({ version: "7.87.2" }),
    });
    expect(detectDecoTanstackMajor(dir)).toBe(7);
  });

  it("@decocms/start is the pre-split framework (6)", () => {
    expect(detectDecoTanstackMajor(site({ "package.json": pkg({ "@decocms/start": "^5.2.0" }) }))).toBe(6);
  });

  it("false positives: Fresh, a plain TanStack app and a missing package.json are not deco TanStack", () => {
    expect(detectDecoTanstackMajor(site({ "deno.json": "{}", "fresh.gen.ts": "" }))).toBeNull();
    expect(detectDecoTanstackMajor(site({ "package.json": pkg({ "@tanstack/react-start": "^1.0.0" }) }))).toBeNull();
    expect(detectDecoTanstackMajor(site({ "package.json": pkg({ "@decocms/vtex-cms": "^1.0.0" }) }))).toBeNull();
  });
});

describe("candidateMajor", () => {
  it("schema.gen.json blocksMajor wins over package.json", () => {
    const dir = site({
      "package.json": pkg({ "@decocms/blocks": "^7.86.0" }),
      ".deco/schema.gen.json": JSON.stringify({ blocksMajor: 8 }),
    });
    expect(candidateMajor(dir)).toBe(8);
  });
  it("falls back to package.json, and is null for neither", () => {
    expect(candidateMajor(site({ "package.json": pkg({ "@decocms/blocks": "^7.0.0" }) }))).toBe(7);
    expect(candidateMajor(site({ "README.md": "x" }))).toBeNull();
  });
});

describe("deco-tanstack source", () => {
  it("is registered, and detectSource picks it for a v7 repo but still Fresh for Fresh", () => {
    expect(getSource("deco-tanstack")?.kind).toBe("deco-tanstack");
    expect(detectSource(site({ "package.json": pkg({ "@decocms/blocks": "^7.1.0" }) })).kind).toBe("deco-tanstack");
    const fresh = site({ "deno.json": JSON.stringify({ imports: { "@deco/deco": "jsr:x" } }), "fresh.gen.ts": "" });
    expect(detectSource(fresh).kind).toBe("deco-fresh");
  });

  it("v7 inventory: sections, content and the generated manifest/invoke", () => {
    const dir = site({
      "package.json": pkg({ "@decocms/blocks": "^7.1.0" }),
      "src/sections/Header/Menu.tsx": "",
      "src/sections/Shelf.tsx": "",
      "src/manifest.gen.ts": "",
      "src/invoke.gen.ts": "",
      ".deco/blocks/pages-home.json": "{}",
    });
    const inv = getSource("deco-tanstack")!.inventory(dir);
    expect(inv.components.map((c) => c.name)).toEqual(["Header/Menu", "Shelf"]);
    expect(inv.components[0]?.scope).toBe("global");
    expect(inv.notes.join("\n")).toMatch(/major 7/);
    expect(inv.notes.join("\n")).toMatch(/v7: generated .*invoke\.gen\.ts/);
    expect(inv.notes.join("\n")).toMatch(/1 saved content blocks/);
  });

  it("v8 inventory: .deco/index.ts and the server functions, not the v7 generated files", () => {
    const dir = site({
      "package.json": pkg({ "@decocms/blocks": "^8.4.0" }),
      "src/sections/Shelf.tsx": "",
      "src/server/cart.functions.ts": "",
      ".deco/index.ts": "",
    });
    const notes = getSource("deco-tanstack")!.inventory(dir).notes.join("\n");
    expect(notes).toMatch(/major 8/);
    expect(notes).toMatch(/\.deco\/index\.ts/);
    expect(notes).toMatch(/1 server function file/);
    expect(notes).not.toMatch(/v7:/);
  });

  it("v8 inventory records the v7 names the block map keeps as aliases", () => {
    const dir = site({
      "package.json": pkg({ "@decocms/blocks": "^8.4.0" }),
      "src/sections/Redesign/Footer.tsx": "",
      "src/sections/Shelf.tsx": "",
      ".deco/index.ts": `export const blocks = { "site/sections/Redesign/Footer.tsx": () => import("../src/sections/Redesign/Footer.tsx") };`,
    });
    const inv = getSource("deco-tanstack")!.inventory(dir).components;
    expect(inv.find((c) => c.name === "Redesign/Footer")?.aliases).toEqual(["site/sections/Redesign/Footer.tsx"]);
    expect(inv.find((c) => c.name === "Shelf")?.aliases).toBeUndefined();
  });

  it("an app's section with the same file name is not an alias of the site's own", () => {
    const dir = site({
      "package.json": pkg({ "@decocms/blocks": "^8.4.0" }),
      "src/sections/Hero.tsx": "",
      ".deco/index.ts": `export const blocks = { "commerce/sections/Hero.tsx": () => import("x"), "website/sections/Hero.tsx": () => import("y"), "site/sections/Hero.tsx": () => import("../src/sections/Hero.tsx") };`,
    });
    const inv = getSource("deco-tanstack")!.inventory(dir).components;
    expect(inv.find((c) => c.name === "Hero")?.aliases).toEqual(["site/sections/Hero.tsx"]);
  });

  it("an empty repo yields no components (floor: the fixtures above did find some)", () => {
    expect(getSource("deco-tanstack")!.inventory(site({ "package.json": pkg({ "@decocms/blocks": "^8.4.0" }) })).components).toEqual([]);
  });
});

describe("intake routing for a deco TanStack site", () => {
  const html = '<script>self.$_TSR={}</script><img src="https://x.vtexassets.com/a.png">';
  const url = "https://www.acme.com.br/";
  it("v7 to tanstack-deco is a framework-upgrade", () => {
    expect(detectFromPage(url, html, {}, { frameworkMajor: 7, target: "tanstack-deco" })).toMatchObject({
      platform: "deco-tanstack",
      suggestedKind: "framework-upgrade",
      suggestedTarget: "tanstack-deco",
    });
    expect(routeDecoTanstack({ frameworkMajor: 6 }).suggestedKind).toBe("framework-upgrade");
  });
  it("v8 to tanstack-deco has nothing to upgrade, and says so", () => {
    const r = detectFromPage(url, html, {}, { frameworkMajor: 8, target: "tanstack-deco" });
    expect(r.suggestedKind).not.toBe("framework-upgrade");
    expect(r.suggestedTarget).toBeUndefined();
    expect(r.note).toContain("nothing to upgrade");
  });
  it("v7 to FastStore and v8 to Next are normal porting, whatever the major", () => {
    expect(routeDecoTanstack({ frameworkMajor: 7, target: "faststore-v4" })).toMatchObject({ suggestedKind: "storefront-replatform", suggestedTarget: "faststore-v4" });
    expect(routeDecoTanstack({ frameworkMajor: 8, target: "faststore-deco-file" })).toMatchObject({ suggestedKind: "storefront-replatform", suggestedTarget: "faststore-deco-file" });
  });
  it("major unknown (live page only) never guesses an upgrade", () => {
    expect(detectFromPage(url, html).suggestedKind).toBe("commerce-backend-swap");
  });
});

describe("framework-upgrade intake", () => {
  const base = { site: { prodUrl: "https://www.acme.com.br" } };
  it("accepts the kind, source.framework and upgrade answers; rejects a bad choice", () => {
    const ok = parseIntake({
      ...base,
      kind: "framework-upgrade",
      source: { framework: { name: "deco-tanstack", from: 7, to: 8 } },
      upgrade: { vtexInvoke: "v8", content: "hosted" },
    });
    expect(ok.errors).toEqual([]);
    expect(parseIntake({ ...base, upgrade: { vtexInvoke: "both" } }).errors).not.toEqual([]);
    expect(parseIntake({ ...base, source: { framework: { name: "fresh", from: 1, to: 2 } } }).errors).not.toEqual([]);
  });
  it("gaps asks the two upgrade questions only for a framework-upgrade", () => {
    const up = intakeGaps({ ...base, kind: "framework-upgrade" });
    expect(up.ask).toEqual(expect.arrayContaining(["upgrade-vtex-invoke", "upgrade-content"]));
    const answered = intakeGaps({ ...base, kind: "framework-upgrade", upgrade: { vtexInvoke: "keep", content: "bundled" } });
    expect(answered.answered.map((a) => a.item)).toEqual(expect.arrayContaining(["upgrade-vtex-invoke", "upgrade-content"]));
    for (const kind of ["framework", "commerce-backend-swap"] as const) {
      const g = intakeGaps({ ...base, kind });
      const all = [...g.ask, ...g.defaulted, ...g.notApplicable, ...g.answered.map((a) => a.item)];
      expect(all.filter((i) => i.startsWith("upgrade-")), kind).toEqual([]);
    }
  });
  it("a confirmed contract defaults them instead of asking", () => {
    const g = intakeGaps({ ...base, kind: "framework-upgrade", autonomy: { confirmedBy: { who: "o", at: "2026-01-01T00:00:00Z" } } });
    expect(g.defaulted).toEqual(expect.arrayContaining(["upgrade-vtex-invoke", "upgrade-content"]));
  });
});

describe("tanstack-deco target is v8", () => {
  it("declares frameworkMajor 8 and one pinned map with ^8.4 floors", () => {
    expect(getTarget("tanstack-deco")?.frameworkMajor).toBe(8);
    const entries = Object.entries(DECO_V8_VERSIONS);
    expect(entries.length).toBe(4);
    for (const [, v] of entries) expect(v).toMatch(/^\^8\.\d+/);
  });
  it("the playbook describes the v8 layout and keeps a v7 note", () => {
    const p = getTarget("tanstack-deco")!.playbook;
    for (const s of [".deco/index.ts", "src/cms.ts", "$.tsx", "tanstack-worker-smoke", "Site still on v7"]) expect(p).toContain(s);
  });
});

describe("tanstackPinDrift", () => {
  const mk = (bindingDev: Record<string, string> | null, installed: Record<string, string>) => {
    const dir = makeTmpDir("pins-").path;
    const put = (name: string, pkg: object) => {
      mkdirSync(join(dir, "node_modules", name), { recursive: true });
      writeFileSync(join(dir, "node_modules", name, "package.json"), JSON.stringify(pkg));
    };
    if (bindingDev) put("@decocms/tanstack", { version: "8.22.0", devDependencies: bindingDev });
    for (const [n, v] of Object.entries(installed)) put(n, { version: v });
    return dir;
  };
  const built = { "@tanstack/react-router": "1.170.42", "@tanstack/react-start": "1.168.61" };

  it("flags a router/start older than the binding is built against (haight: 1.166.x vs 8.22)", () => {
    const d = tanstackPinDrift(mk(built, { "@tanstack/react-router": "1.166.7", "@tanstack/react-start": "1.166.8" }));
    expect(d?.map((x) => `${x.name}@${x.builtAgainst}`)).toEqual([
      "@tanstack/react-router@1.170.42",
      "@tanstack/react-start@1.168.61",
    ]);
  });
  it("equal or newer is aligned", () => {
    expect(tanstackPinDrift(mk(built, { "@tanstack/react-router": "1.170.42", "@tanstack/react-start": "1.169.7" }))).toEqual([]);
  });
  it("no install / no binding → cannot tell", () => {
    expect(tanstackPinDrift(mk(null, {}))).toBeNull();
    expect(tanstackPinDrift(mk(built, {}))).toBeNull();
  });
});
