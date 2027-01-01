import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openStatesRecordCommand } from "../../src/commands/open-states.ts";
import {
  openingId,
  pagesToVisit,
  readOpenStates,
  readRecordedFile,
  recordOpenStates,
} from "../../src/migrate/open-states.ts";
import { serveStore } from "../helpers/open-states-page.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("openingId and pagesToVisit", () => {
  it("names one opening the same on every viewport, and visits the first page of each kind, home first", () => {
    expect(openingId("menu", "Abrir menu", "html > body > button")).toBe("menu-abrir-menu");
    expect(openingId("minicart", "", "html > body > button:nth-of-type(2)")).toMatch(
      /^minicart-[a-z0-9]+$/,
    );
    const plan = {
      pages: [
        { path: "/c/shoes", kind: "plp" },
        { path: "/c/bags", kind: "plp" },
        { path: "/", kind: "home" },
        { path: "/p/x", kind: "pdp", status: "skipped" },
        { path: "/p/y", kind: "pdp" },
      ],
    };
    expect(pagesToVisit(plan, null, 6).map((p) => p.path)).toEqual(["/", "/c/shoes", "/p/y"]);
    // Only pages the recording holds; none planned → the recording's own.
    expect(pagesToVisit(plan, ["/", "/p/y"], 6).map((p) => p.path)).toEqual(["/", "/p/y"]);
    expect(pagesToVisit(null, ["/a", "/"], 6).map((p) => p.path)).toEqual(["/", "/a"]);
  });
});

describe("a recording without openings", () => {
  it("is refused by the recorder when there is no recording at all", async () => {
    const tmp = makeTmpDir();
    expect(await openStatesRecordCommand({ recording: tmp.path, json: true })).toBe(2);
    tmp.cleanup();
  });

  it("reads as not recorded, never as none", () => {
    const tmp = makeTmpDir();
    writeFileSync(join(tmp.path, "context.json"), "{}");
    expect(readOpenStates(tmp.path)).toBeNull();
    tmp.cleanup();
  });
});

describe("recordOpenStates on a store page", () => {
  let store: Awaited<ReturnType<typeof serveStore>>;
  const tmp = makeTmpDir();
  beforeAll(async () => {
    store = await serveStore();
  });
  afterAll(async () => {
    await store?.close();
    tmp.cleanup();
  });

  it("records each opening once per viewport, global ones once, and drops what leaves the page", async () => {
    mkdirSync(tmp.path, { recursive: true });
    const rec = await recordOpenStates({
      recordingDir: tmp.path,
      prodUrl: store.origin,
      viewports: ["mobile", "desktop"],
      pages: [
        { path: "/", kind: "home" },
        { path: "/c/roupas", kind: "plp" },
      ],
      budgetMs: 90_000,
    });
    const ids = rec.states.map((s) => s.id);
    expect(rec.states.length).toBeGreaterThanOrEqual(3);
    expect(ids).toContain("menu-abrir-menu");
    expect(ids).toContain("minicart-sacola");
    expect(ids).toContain("megamenu-novidades");
    expect(ids.join()).not.toContain("promo");
    const menu = rec.states.find((s) => s.id === "menu-abrir-menu");
    expect(menu?.global).toBe(true);
    expect(menu?.pages).toEqual(["/", "/c/roupas"]);
    const m = menu?.views.mobile;
    expect(m?.status).toBe("open");
    if (m?.status !== "open") return;
    expect(m.page).toBe("/");
    expect(m.links.map((l) => `${l.level}:${l.href}`)).toEqual([
      "1:/roupas",
      "1:/calcados",
      "1:/acessorios",
      "2:/roupas/camisetas",
      "2:/roupas/calcas",
    ]);
    expect(m.shot && existsSync(join(tmp.path, m.shot))).toBe(true);
    expect(readRecordedFile(tmp.path, m.html)).toContain("Roupas");
    expect(readOpenStates(tmp.path)?.states.length).toBe(rec.states.length);
    expect(rec.refused.map((r) => r.why)).toContain("buys");
  }, 120_000);
});
