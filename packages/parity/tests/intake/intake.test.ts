import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { intakeValidateCommand } from "../../src/commands/intake.ts";
import { detectFromPage } from "../../src/intake/detect.ts";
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
    expect(js.properties.site.required).toEqual(["prodUrl"]);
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
      source: { liveOnly: true },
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
    expect(detectFromPage(url, fs)).toMatchObject({ platform: "faststore" });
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

  it("false positive: a plain Vite/TanStack-looking page with no commerce or deco signal is `other`", () => {
    const d = detectFromPage(url, "<html><script>self.$_TSR={}</script></html>");
    expect(d.platform).toBe("other");
    expect(d.vtexAccount).toBeUndefined();
  });

  it("Shopify and an unknown site", () => {
    expect(detectFromPage(url, '<link href="https://cdn.shopify.com/s/x.css">').platform).toBe(
      "shopify",
    );
    const other = detectFromPage(url, "<html>hello</html>");
    expect(other.platform).toBe("other");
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

it("the stub site directory knows nothing", async () => {
  const { stubSiteDirectory } = await import("../../src/intake/site-directory.ts");
  expect(await stubSiteDirectory.search("acme")).toEqual([]);
});
