import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { intakeValidateCommand } from "../../src/commands/intake.ts";
import { checkoutOwner, detectFromPage, detectUrl, loginModeFromFetch } from "../../src/intake/detect.ts";
import { intakeGaps } from "../../src/intake/gaps.ts";
import { intakeJsonSchema, parseIntake } from "../../src/intake/schema.ts";
import { TARGETS, listTargets, targetUsesPlatformLogin } from "../../src/migrate/targets/index.ts";
import { intakeApi } from "../../src/server/intake-routes.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const minimal = { site: { prodUrl: "https://www.acme.com.br" } };

describe("intake schema", () => {
  it("only the prod URL is required, and parsing adds no defaults", () => {
    const r = parseIntake(minimal);
    expect(r.errors).toEqual([]);
    // A default here would turn "nobody said" into "somebody chose".
    expect(r.intake).toEqual(minimal);
  });

  it("rejects a missing/invalid URL, an unregistered target, a non-true code scope", () => {
    expect(parseIntake({}).errors.join()).toContain("site");
    expect(parseIntake({ site: { prodUrl: "acme" } }).errors.join()).toContain("site.prodUrl");
    expect(parseIntake({ ...minimal, target: { id: "wordpress" } }).errors.join()).toContain(
      "target.id",
    );
    expect(parseIntake({ ...minimal, scope: { code: false } }).errors.join()).toContain(
      "scope.code",
    );
    expect(
      parseIntake({ ...minimal, autonomy: { confirmedBy: { who: "x", at: "yesterday" } } }).errors,
    ).not.toEqual([]);
  });

  it("JSON Schema carries the registered targets and the one required field", () => {
    const js = intakeJsonSchema() as any;
    // prodUrl is required unless source.design is set: a refine, which JSON Schema cannot carry,
    // so the property stays declared but is no longer in `required`.
    expect(js.properties.site.properties.prodUrl).toBeDefined();
    expect(js.properties.site.required ?? []).toEqual([]);
    expect(js.required).toEqual(["site"]);
    expect(js.properties.target.properties.id.enum).toEqual(listTargets().map((t) => t.id));
  });

  it("targets: one entry per target, platformLogin mirrors the registry", () => {
    const list = listTargets();
    expect(list.length).toBeGreaterThanOrEqual(3);
    expect(new Set(list.map((t) => t.id)).size).toBe(list.length);
    for (const t of list) {
      expect(TARGETS[t.id], t.id).toBeDefined();
      expect(t.platformLogin).toBe(targetUsesPlatformLogin(t.id));
      expect(t.label).toBeTruthy();
    }
    expect(list.find((t) => t.id === "tanstack-deco")?.platformLogin).toBe(false);
    expect(list.find((t) => t.id === "faststore-v4")?.platformLogin).toBe(true);
  });

  it("validate command: exit codes", () => {
    const tmp = makeTmpDir();
    const ok = join(tmp.path, "ok.json");
    const bad = join(tmp.path, "bad.json");
    writeFileSync(ok, JSON.stringify(minimal));
    writeFileSync(bad, JSON.stringify({ site: {} }));
    expect(intakeValidateCommand(ok, { json: true })).toBe(0);
    expect(intakeValidateCommand(bad, { json: true })).toBe(1);
    expect(intakeValidateCommand(join(tmp.path, "missing.json"), { json: true })).toBe(1);
    tmp.cleanup();
  });
});

describe("source.design (Figma as the source)", () => {
  const design = { file: "/tmp/staged.fig" };

  it("prodUrl stays required without a design, and becomes optional with one", () => {
    expect(parseIntake({ site: { brand: "Acme" } }).errors.join()).toContain("site.prodUrl");
    expect(parseIntake({ site: { brand: "Acme" }, source: { stack: "other" } }).intake).toBeUndefined();
    const ok = parseIntake({ site: { brand: "Acme" }, source: { design } });
    expect(ok.errors).toEqual([]);
    expect(ok.intake?.source?.design?.file).toBe("/tmp/staged.fig");
  });

  it("validates the design block", () => {
    const bad = (d: unknown) => parseIntake({ site: {}, source: { design: d } }).errors.join();
    expect(bad({})).toContain("source.design.file");
    expect(bad({ file: "" })).toContain("source.design.file");
    expect(bad({ file: "a.fig", mode: "clone" })).toContain("source.design.mode");
    expect(
      parseIntake({
        site: {},
        source: { design: { ...design, frames: ["1:2"], mode: "redesign", remote: { fileId: "f1" } } },
      }).errors,
    ).toEqual([]);
  });

  it("a design answers `source`, and a stated new site is not asked for prodUrl", () => {
    const g = intakeGaps({ site: { brand: "Acme" }, source: { design: { ...design, mode: "new-site" as const } } });
    expect(g.answered.find((a) => a.item === "source")?.field).toBe("source.design");
    expect(g.answered.find((a) => a.item === "design-mode")?.value).toBe("new-site");
    expect(g.ask).not.toContain("source");
    expect(g.ask).not.toContain("prod-url");
    expect(g.notApplicable).toEqual(["prod-url"]);
  });

  it("an unstated design mode is asked, and prodUrl stays open until the mode is new-site", () => {
    const g = intakeGaps({ site: { brand: "Acme" }, source: { design } });
    expect(g.ask).toEqual(expect.arrayContaining(["design-mode", "prod-url"]));
    expect(g.notApplicable).toEqual([]);
    // A confirmed contract does not default the mode: it decides whether there is a prod at all.
    const confirmed = intakeGaps({
      site: { brand: "Acme" },
      source: { design },
      autonomy: { confirmedBy: { who: "x", at: "2026-01-01T00:00:00Z" } },
    });
    expect(confirmed.ask).toContain("design-mode");
    expect(confirmed.notApplicable).not.toContain("prod-url");
  });

  it("a redesign has a legacy site: prodUrl is answered when given, asked when not", () => {
    const redesign = { ...design, mode: "redesign" as const };
    expect(intakeGaps({ site: { prodUrl: "https://acme.test" }, source: { design: redesign } }).answered.map((a) => a.item)).toContain("prod-url");
    const g = intakeGaps({ site: {}, source: { design: redesign } });
    expect(g.ask).toContain("prod-url");
    expect(g.notApplicable).toEqual([]);
  });

  it("without a design nothing changes: prod-url is asked, source stays open when confirmed", () => {
    const g = intakeGaps({ site: { prodUrl: "https://acme.test" }, autonomy: { confirmedBy: { who: "x", at: "2026-01-01T00:00:00Z" } } });
    expect(g.ask).toContain("source");
    expect(g.notApplicable).toEqual([]);
    expect([...g.ask, ...g.defaulted, ...g.answered.map((a) => a.item)]).not.toContain("design-mode");
  });
});

describe("intakeGaps (what discovery still asks)", () => {
  it("unconfirmed: answered items are not asked, the rest are", () => {
    const g = intakeGaps({
      ...minimal,
      target: { id: "tanstack-deco" },
      source: { repo: "acme/store" },
    } as never);
    const answered = g.answered.map((a) => a.item);
    expect(answered).toEqual(expect.arrayContaining(["prod-url", "target", "source"]));
    expect(g.ask).not.toContain("target");
    expect(g.ask).toContain("budgets");
    expect(g.sendContract).toBe(true);
    expect(g.confirmed).toBe(false);
  });

  const confirmedBy = { who: "wizard:jonas", at: "2026-11-18T10:00:00Z" };

  it("confirmed and complete enough: no contract message, gaps take defaults", () => {
    const g = intakeGaps({
      ...minimal,
      source: { codeAccess: "none" },
      autonomy: { confirmedBy },
    } as never);
    expect(g.sendContract).toBe(false);
    expect(g.ask).toEqual([]);
    expect(g.defaulted).toContain("budgets");
  });

  it("confirmed but no source answer: only the source gate is still asked (live-only is never a default)", () => {
    const g = intakeGaps({ ...minimal, autonomy: { confirmedBy } } as never);
    expect(g.ask).toEqual(["source"]);
    expect(g.sendContract).toBe(true);
  });

  it("hosting: asked for tanstack-deco, settled by the intake, not applicable elsewhere", () => {
    const ask = intakeGaps({ ...minimal, target: { id: "tanstack-deco" } } as never);
    expect(ask.ask).toContain("hosting");
    const set = intakeGaps({ ...minimal, target: { id: "tanstack-deco", hosting: "end" } } as never);
    expect(set.answered.find((a) => a.item === "hosting")?.value).toBe("end");
    const upgrade = intakeGaps({ ...minimal, kind: "framework-upgrade" } as never);
    expect([...upgrade.ask, ...upgrade.defaulted]).not.toContain("hosting");
  });

  it("an explicit false/0 counts as an answer", () => {
    const g = intakeGaps({
      ...minimal,
      autonomy: { huntMinutes: 0 },
      scope: { catalog: false },
    } as never);
    expect(g.answered.find((a) => a.item === "hunt-minutes")?.value).toBe(0);
  });
});

describe("detectFromPage", () => {
  const url = "https://www.acme.com.br/";
  const io =
    '<script>window.__RUNTIME__={}</script><script src="/render-runtime.js"></script><img src="https://acme.vtexassets.com/arquivos/ids/1">';
  const fresh =
    '<html><body><script src="/_frsh/js/abc/island-cart.js"></script><img src="https://assets.decocache.com/acmesite/uuid/a.png"><img src="https://acme.vtexassets.com/a.png"></body></html>';
  const fs = `<div ${"data-fs-x ".repeat(5)}></div>`.replace(/data-fs-x/g, "data-fs-x");

  it("VTEX IO with the account name", () => {
    const d = detectFromPage(url, io);
    expect(d).toMatchObject({
      platform: "vtex-io",
      vtexAccount: "acme",
      suggestedTarget: "tanstack-deco",
      suggestedSource: "skills/source-vtex-io/SKILL.md",
    });
  });

  it("deco Fresh on a custom domain, with the deco site name and the VTEX backend", () => {
    expect(detectFromPage(url, fresh)).toMatchObject({
      platform: "deco-fresh",
      decoSite: "acmesite",
      vtexAccount: "acme",
      commerce: "vtex",
    });
  });

  it("FastStore", () => {
    expect(detectFromPage(url, fs)).toMatchObject({ platform: "faststore", suggestedKind: "storefront-replatform" });
  });

  it("deco TanStack is the target already: no suggested target", () => {
    const d = detectFromPage(
      url,
      '<script>self.$_TSR={}</script><img src="https://acme.vtexassets.com/a.png">',
    );
    expect(d.platform).toBe("deco-tanstack");
    expect(d.suggestedTarget).toBeUndefined();
    expect(d.note).toContain("Already");
  });

  it("false positive: a plain Vite/TanStack-looking page with no commerce or deco signal is `unknown`", () => {
    const d = detectFromPage(url, "<html><script>self.$_TSR={}</script></html>");
    expect(d.platform).toBe("unknown");
    expect(d.vtexAccount).toBeUndefined();
  });

  it("Shopify and an unknown site", () => {
    expect(detectFromPage(url, '<link href="https://cdn.shopify.com/s/x.css">').platform).toBe(
      "shopify",
    );
    const other = detectFromPage(url, "<html>hello</html>");
    expect(other.platform).toBe("unknown");
    expect(other.suggestedSource).toBeUndefined();
  });

  it("reads the VTEX account from a header when the HTML hides it", () => {
    expect(
      detectFromPage(url, io.replace("acme.vtexassets", "x.example"), { "x-vtex-account": "acme2" })
        .vtexAccount,
    ).toBe("acme2");
  });
});

describe("intakeApi", () => {
  it("serves schema, targets, validate; ignores other paths; rejects non-http detect", async () => {
    const q = new URLSearchParams();
    expect((await intakeApi("GET", "/api/intake/schema", q))?.status).toBe(200);
    expect(
      ((await intakeApi("GET", "/api/intake/targets", q))?.json as unknown[]).length,
    ).toBeGreaterThan(0);
    expect((await intakeApi("POST", "/api/intake/validate", q, {}))?.json).toMatchObject({
      ok: false,
    });
    expect((await intakeApi("POST", "/api/intake/validate", q, minimal))?.json).toMatchObject({
      ok: true,
    });
    expect(await intakeApi("GET", "/api/other", q)).toBeNull();
    expect(
      (
        await intakeApi(
          "GET",
          "/api/intake/detect",
          new URLSearchParams({ url: "file:///etc/passwd" }),
        )
      )?.status,
    ).toBe(400);
  });
});

describe("discovery.md covers every intake item", () => {
  it("names each `gaps` item in its table", async () => {
    const { readFileSync } = await import("node:fs");
    const { resolve } = await import("node:path");
    const md = readFileSync(resolve(__dirname, "../../../../skills/migration-orchestrator/phases/discovery.md"), "utf8");
    const g = intakeGaps(minimal);
    const items = [...g.answered.map((a) => a.item), ...g.ask];
    // Floor: an empty list would pass the loop having compared nothing.
    expect(items.length).toBeGreaterThanOrEqual(15);
    for (const item of items) expect(md, item).toContain(`\`${item}\``);
  });
});

describe("site directory", () => {
  it("a URL or hostname resolves without a lookup; a brand name does not", async () => {
    const { domainFromInput } = await import("../../src/intake/site-directory.ts");
    expect(domainFromInput("www.acme.com.br/loja")).toBe("https://www.acme.com.br");
    expect(domainFromInput("http://acme.com")).toBe("http://acme.com");
    expect(domainFromInput("acme")).toBeNull();
    expect(domainFromInput("Acme Store")).toBeNull();
    expect(domainFromInput("")).toBeNull();
  });

  it("merges fleet and web, fleet first, one entry per host, tolerating a failing provider", async () => {
    const { searchSites, stubDirectory } = await import("../../src/intake/site-directory.ts");
    expect(await stubDirectory("fleet").search("acme")).toEqual([]);
    const fleet = { provider: "fleet" as const, search: async () => [{ provider: "fleet" as const, site: "acme", host: "acme.com.br" }] };
    const web = { provider: "web" as const, search: async () => [{ provider: "web" as const, host: "acme.com.br" }, { provider: "web" as const, host: "acme.com" }] };
    const broken = { provider: "web" as const, search: async () => { throw new Error("quota"); } };
    expect(await searchSites([web, fleet], "acme")).toEqual([
      { provider: "fleet", site: "acme", host: "acme.com.br" },
      { provider: "web", host: "acme.com" },
    ]);
    expect(await searchSites([fleet, broken], "acme")).toHaveLength(1);
    expect((await searchSites([], "acme.com"))[0]).toEqual({ provider: "web", host: "acme.com" });
  });
});

describe("intake kind and code access", () => {
  it("accepts the four kinds and code access, rejects a repo with no code", () => {
    for (const kind of ["framework", "storefront-replatform", "commerce-backend-swap", "new-site"])
      expect(parseIntake({ ...minimal, kind }).errors, kind).toEqual([]);
    expect(parseIntake({ ...minimal, kind: "migration" }).errors).not.toEqual([]);
    expect(parseIntake({ ...minimal, source: { codeAccess: "none" } }).errors).toEqual([]);
    expect(parseIntake({ ...minimal, source: { codeAccess: "none", repo: "a/b" } }).errors.join()).toContain("source.repo");
    expect(parseIntake({ ...minimal, source: { codeAccess: "repo", repo: "a/b" } }).errors).toEqual([]);
  });

  it("JSON Schema still renders with the cross-field rule", () => {
    const js = intakeJsonSchema() as any;
    expect(js.properties.kind.enum).toHaveLength(6);
    expect(js.properties.source.properties.codeAccess.enum).toEqual(["repo", "none"]);
  });

  it("codeAccess none answers the source gate; a swap never defaults the backend", () => {
    const confirmedBy = { who: "w", at: "2026-11-18T10:00:00Z" };
    const g = intakeGaps({ ...minimal, source: { codeAccess: "none" }, autonomy: { confirmedBy } });
    expect(g.ask).toEqual([]);
    const swap = intakeGaps({ ...minimal, kind: "commerce-backend-swap", source: { codeAccess: "repo" }, autonomy: { confirmedBy } });
    expect(swap.ask).toEqual(["target-commerce"]);
    expect(intakeGaps({ ...minimal, source: { codeAccess: "repo" }, autonomy: { confirmedBy } }).ask).toEqual([]);
  });
});

describe("detect: signals with evidence", () => {
  const url = "https://www.acme.com.br/";
  it("VTEX IO: kind, alternative target, account and evidence", () => {
    const d = detectFromPage(url, '<script>window.__RUNTIME__={}</script><script src="/render-runtime.js"></script><img src="https://acme.vtexassets.com/a.png">', { "x-vtex-cache": "1" });
    // No access stated: the FastStore target that renders without the client's account comes first.
    expect(d).toMatchObject({ platform: "vtex-io", suggestedKind: "storefront-replatform", alternativeTargets: ["faststore-deco-file", "faststore-v4"], vtexAccount: "acme" });
    expect(d.faststore?.target).toBe("faststore-deco-file");
    expect(d.evidence.platform).toEqual(expect.arrayContaining(["__RUNTIME__ + render-runtime", "x-vtex-cache"]));
    expect(d.evidence.vtexAccount?.length).toBe(1);
  });
  it("VTEX backend with no storefront signal is unknown, not a guess", () => {
    const d = detectFromPage(url, '<img src="https://acme.vtexassets.com/a.png">');
    expect(d.platform).toBe("unknown");
    expect(d.suggestedKind).toBe("unknown");
    expect(d.suggestedTarget).toBeUndefined();
  });
  it("two IO tells plus the VTEX backend is enough, one is not", () => {
    const two = detectFromPage(url, '<script src="/_v/segment/x"></script><img src="https://acme.vtexassets.com/a.png">render-server', {});
    expect(two.platform).toBe("vtex-io");
    expect(detectFromPage(url, '<script src="/_v/segment/x"></script><img src="https://acme.vtexassets.com/a.png">').platform).toBe("unknown");
  });
  it("Wake, deco Fresh (framework), deco TanStack (swap)", () => {
    expect(detectFromPage(url, '<script src="https://static.fbits.net/storefront-sdk/x.js"></script>').platform).toBe("wake");
    expect(detectFromPage(url, '<script src="/_frsh/js/a/island-x.js"></script>').suggestedKind).toBe("framework");
    const t = detectFromPage(url, '<script>self.$_TSR={}</script><img src="https://x.vtexassets.com/a.png">');
    expect(t).toMatchObject({ platform: "deco-tanstack", suggestedKind: "commerce-backend-swap" });
    expect(t.suggestedTarget).toBeUndefined();
  });
  it("login and checkout ownership: only platform evidence says platform", () => {
    expect(loginModeFromFetch(url, `${url}login`, 200, '<script src="/x/vtex.my-authentication@1/a.js"></script>', { "x-vtex-io": "1" })).toBe("platform");
    expect(loginModeFromFetch(url, `${url}login`, 200, '<form><input type="email"><input type="password"></form>', {})).toBe("site-code");
    expect(loginModeFromFetch(url, `${url}login`, 200, "<div id=app></div>", {})).toBe("unknown");
    expect(checkoutOwner(url, "https://acme.vtexcommercestable.com.br/checkout", 200, {}).owner).toBe("platform");
    expect(checkoutOwner(url, `${url}checkout`, 200, {}).owner).toBe("unknown");
    expect(checkoutOwner(url, `${url}checkout`, 404, {}).owner).toBe("none");
  });
});

describe("detectUrl (whole probe, stubbed network)", () => {
  afterEach(() => vi.unstubAllGlobals());
  const reply = (body: string, init: { status?: number; headers?: Record<string, string>; url?: string } = {}) => {
    const r = new Response(body, { status: init.status ?? 200, headers: init.headers });
    if (init.url) Object.defineProperty(r, "url", { value: init.url });
    return r;
  };
  it("reads home, login, checkout and sitemap, with evidence for each", async () => {
    const home = '<script>window.__RUNTIME__={}</script><script src="/render-runtime.js"></script><img src="https://acme.vtexassets.com/a.png">';
    const sm = '<urlset><url><loc>https://www.acme.com.br/</loc></url><url><loc>https://www.acme.com.br/camiseta/p</loc></url><url><loc>https://www.acme.com.br/roupas</loc></url></urlset>';
    vi.stubGlobal("fetch", async (input: string) => {
      const u = new URL(input);
      if (u.pathname === "/login") return reply('<script src="/vtex.my-authentication@1/a.js"></script>', { headers: { "x-vtex-io": "1" } });
      if (u.pathname === "/checkout") return reply("", { url: "https://acme.vtexcommercestable.com.br/checkout" });
      if (u.pathname === "/sitemap.xml") return reply(sm);
      return reply(home, { headers: { "x-vtex-cache": "1" } });
    });
    const d = await detectUrl("https://www.acme.com.br/");
    expect(d).toMatchObject({ platform: "vtex-io", login: "platform", checkout: "platform", suggestedKind: "storefront-replatform" });
    expect(d.sitemap).toMatchObject({ present: true, isIndex: false, sampled: 3 });
    expect(Object.values(d.sitemap.kinds ?? {}).reduce((a, b) => a + b, 0)).toBe(3);
    for (const k of ["platform", "login", "checkout", "sitemap"]) expect(d.evidence[k]?.length, k).toBeGreaterThan(0);
  });
  it("failed probes degrade to unknown / not present, never a guess", async () => {
    vi.stubGlobal("fetch", async (input: string) => {
      if (new URL(input).pathname === "/") return reply("<html>hi</html>");
      throw new Error("boom");
    });
    const d = await detectUrl("https://www.acme.com.br/");
    expect(d).toMatchObject({ platform: "unknown", login: "unknown", checkout: "unknown", sitemap: { present: false } });
  });
});

describe("kind optimize (#1069)", () => {
  const opt = {
    site: { prodUrl: "https://www.example.com" },
    kind: "optimize",
    source: { codeAccess: "repo", repo: "acme/store" },
    target: { repo: "acme/store" },
  };
  it("is the site's own repository, as source and target", () => {
    expect(parseIntake(opt).errors).toEqual([]);
    expect(parseIntake({ ...opt, target: { repo: "acme/other" } }).errors).toEqual([
      "target.repo: kind optimize needs source.repo, and target.repo the same repository",
    ]);
    expect(parseIntake({ ...opt, source: { codeAccess: "none" }, target: {} }).errors).toHaveLength(
      1,
    );
  });
  it("asks nothing about hosting: the site is hosted already", () => {
    const g = intakeGaps(parseIntake(opt).intake as never);
    expect(g.notApplicable).toContain("hosting");
  });
});
