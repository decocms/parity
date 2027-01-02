import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Inventory } from "../../src/migrate/inventory.ts";
import {
  checklistFile,
  cutoverReadinessItem,
  recordItem,
  syncHubItems,
} from "../../src/qa/checklist.ts";
import {
  GO_LIVE_HOLDS,
  GO_LIVE_KINDS,
  goLiveListView,
  itemId,
  productionKnowledge,
  wantedItems,
} from "../../src/qa/go-live-list.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const host = (h: string, url = `https://${h}/x.js`) => ({ host: h, kind: "script" as const, url });
const app = (vendor: string, hosts: ReturnType<typeof host>[]) => ({
  ...{
    vendor,
    name: vendor,
    origin: "third-party" as const,
    sections: [],
    templates: [],
    decision: null,
  },
  hosts,
});
function inv(over: Partial<Inventory> = {}): Inventory {
  return {
    ...{
      version: 1,
      prod: "https://www.example.com",
      startedAt: "2027-01-01T00:00:00Z",
      finishedAt: "2027-01-01T01:00:00Z",
    },
    ...{
      platform: "vtex",
      status: "complete",
      outOfScope: 0,
      routesTotal: 2,
      templates: [],
      attention: [],
      apps: [],
    },
    bounds: { maxMs: 1, concurrency: 1, delayMs: 0, sample: 1, maxOther: 1, maxPages: 1 },
    sitemaps: { found: 1, read: 1, failed: [], urls: 2 },
    kinds: {
      home: { routes: 1, requested: 1, read: 1 },
      pdp: { routes: 1, requested: 1, read: 1 },
    },
    routes: [
      { path: "/", kind: "home", found: ["sitemap"], status: 200 },
      { path: "/old", kind: "other", found: ["sitemap"], status: 301, redirect: "/new" },
    ],
    sections: [{ id: "newsletter-signup", templates: ["home-a"], repeats: 1 }],
    ...over,
  } as Inventory;
}
const FULL = inv({
  apps: [
    app("googletagmanager.com", [
      host("www.googletagmanager.com", "https://www.googletagmanager.com/gtm.js?id=GTM-ABC123"),
    ]),
    app("zendesk.com", [host("static.zdassets.com")]),
    app("clarity.ms", [host("www.clarity.ms")]),
  ],
});

describe("what production has, for the go-live list", () => {
  it("names each kind a store read in full has, with its tag manager's container", () => {
    const k = productionKnowledge(FULL);
    expect(Object.keys(k.has)).toHaveLength(9);
    expect(Object.values(k.has).every((v) => v === true)).toBe(true);
    expect(k.containers).toEqual(["GTM-ABC123"]);
  });

  it("a store that loads recaptcha and a payment script has no tag manager, chat or pixel (false positive)", () => {
    const k = productionKnowledge(
      inv({
        apps: [
          app("google.com", [host("www.google.com", "https://www.google.com/recaptcha/api.js")]),
          app("pay.example.net", [host("js.pay.example.net")]),
        ],
        sections: [{ id: "hero-banner", templates: [], repeats: 1 } as never],
        routes: [{ path: "/", kind: "home", found: ["sitemap"], status: 200 }],
      }),
    );
    expect(k.has).toMatchObject({
      "tag-manager": false,
      chat: false,
      pixels: false,
      forms: false,
      redirects: false,
    });
    expect(wantedItems(k).map((i) => i.id)).toEqual([
      itemId("purchase"),
      itemId("indexing"),
      itemId("speed"),
      itemId("deco-analytics"),
    ]);
  });

  it("production not read is 'could not tell' for every kind, never 'has none'", () => {
    for (const k of [productionKnowledge(null), productionKnowledge(inv({ kinds: {} }))]) {
      expect(k.read).toBeNull();
      const items = wantedItems(k);
      expect(items).toHaveLength(GO_LIVE_KINDS.length);
      // deco's own analytics is asked of every migration: no reading of production is needed to know it.
      const own = items.filter((i) => i.id === itemId("deco-analytics"));
      expect(own).toHaveLength(1);
      expect(own[0]).toMatchObject({ known: true, holds: true, label: "Deco Analytics" });
      for (const i of items.filter((i) => !own.includes(i))) {
        expect(i.known).toBe(false);
        expect(i.label).toContain("não deu para saber");
      }
    }
  });

  it("a partial reading keeps what it did not see as not known, not absent", () => {
    const k = productionKnowledge(inv({ status: "partial" }));
    expect(k.has.chat).toBeNull();
    expect(k.has["tag-manager"]).toBeNull();
    expect(wantedItems(k).find((i) => i.id === itemId("chat"))?.known).toBe(false);
  });

  it("the site profile the owner answered wins over the reading for the purchase", () => {
    expect(productionKnowledge(FULL, "content").has.purchase).toBe(false);
    expect(
      productionKnowledge(
        inv({ platform: null, kinds: { home: { routes: 1, requested: 1, read: 1 } } }),
        "commerce",
      ).has.purchase,
    ).toBe(true);
  });

  it("holds go-live as the owner decided, each item with who does it and what proves it", () => {
    const items = wantedItems(productionKnowledge(FULL));
    expect(items).toHaveLength(9);
    const holds = Object.fromEntries(items.map((i) => [i.id.replace("golive-", ""), i.holds]));
    expect(holds).toEqual(GO_LIVE_HOLDS);
    expect(holds).toMatchObject({
      "tag-manager": true,
      purchase: true,
      forms: true,
      redirects: true,
      indexing: true,
      speed: false,
      chat: false,
      pixels: true,
      "deco-analytics": true,
    });
    for (const i of items) {
      expect(i.section).toBe("cutover");
      expect(i.who?.length).toBeGreaterThan(3);
      expect(i.proof?.length).toBeGreaterThan(10);
    }
    expect(items[0]?.label).toBe("Tag manager (GTM-ABC123)");
  });
});

describe("the list in the checklist", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("golist-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
  });
  afterEach(() => tmp.cleanup());
  const file = () => JSON.parse(readFileSync(checklistFile(dir), "utf8"));

  it("adds, refreshes and drops only what the hub wrote and nobody touched; a person's verdict stays", () => {
    const unknown = wantedItems(productionKnowledge(null));
    expect(syncHubItems(dir, "go-live-list", unknown).added).toHaveLength(9);
    recordItem(dir, itemId("chat"), { status: "partial", note: "abre, não responde", by: "ana" });
    // A second call with the same list writes nothing.
    expect(syncHubItems(dir, "go-live-list", unknown)).toEqual({
      added: [],
      refreshed: [],
      dropped: [],
    });
    // Production read: no pixel and no chat any more.
    const known = wantedItems(
      productionKnowledge(
        inv({ apps: [app("googletagmanager.com", [host("www.googletagmanager.com")])] }),
      ),
    );
    const r = syncHubItems(dir, "go-live-list", known);
    expect(r.dropped).toEqual([itemId("pixels")]);
    const chat = file().items.find((i: { id: string }) => i.id === itemId("chat"));
    expect(chat).toMatchObject({ status: "partial", note: "abre, não responde", by: "ana" });
    const tag = file().items.find((i: { id: string }) => i.id === itemId("tag-manager"));
    expect(tag).toMatchObject({
      known: true,
      label: "Tag manager",
      status: "todo",
      origin: "go-live-list",
    });
    expect(r.refreshed).toContain(itemId("tag-manager"));
  });

  it("never replaces an item of the same id a person added, and never overwrites an invalid checklist", () => {
    mkdirSync(join(dir, "qa"), { recursive: true });
    writeFileSync(
      checklistFile(dir),
      JSON.stringify({
        version: 1,
        items: [{ id: itemId("speed"), section: "cutover", label: "minha", status: "done" }],
      }),
    );
    syncHubItems(dir, "go-live-list", wantedItems(productionKnowledge(FULL)));
    expect(file().items.find((i: { id: string }) => i.id === itemId("speed"))).toMatchObject({
      label: "minha",
      status: "done",
    });
    writeFileSync(checklistFile(dir), "{ not json");
    expect(() => syncHubItems(dir, "go-live-list", [])).toThrow(/never overwritten/);
    expect(readFileSync(checklistFile(dir), "utf8")).toBe("{ not json");
  });

  it("the cutover gate: holding items decide, warnings are said and never hold, and warnings alone are no pass", () => {
    syncHubItems(dir, "go-live-list", wantedItems(productionKnowledge(FULL)));
    const holding = wantedItems(productionKnowledge(FULL)).filter((i) => i.holds);
    expect(holding).toHaveLength(7);
    for (const i of holding) recordItem(dir, i.id, { status: "done", note: "ok", by: "ana" });
    const r = cutoverReadinessItem(dir);
    expect(r?.status).toBe("pass");
    expect(r?.detail).toContain("só avisam, em aberto: Velocidade, Chat");
    recordItem(dir, itemId("purchase"), { status: "todo" });
    expect(cutoverReadinessItem(dir)?.status).toBe("unknown");
    // Only warnings left: nothing that holds was checked.
    writeFileSync(checklistFile(dir), JSON.stringify({ version: 1, items: [] }));
    syncHubItems(
      dir,
      "go-live-list",
      wantedItems(productionKnowledge(FULL)).filter((i) => !i.holds),
    );
    expect(cutoverReadinessItem(dir)?.status).toBe("unknown");
  });

  it("a cutover note with no `holds` still holds, as before", () => {
    mkdirSync(join(dir, "qa"), { recursive: true });
    writeFileSync(
      checklistFile(dir),
      JSON.stringify({
        version: 1,
        items: [{ id: "dns", section: "cutover", label: "DNS", status: "todo" }],
      }),
    );
    expect(cutoverReadinessItem(dir)?.status).toBe("unknown");
  });

  it("the screen's view: counts what holds and what warns, and an empty list is empty, not ready", () => {
    expect(goLiveListView(dir)).toMatchObject({
      state: "ok",
      items: [],
      holding: 0,
    });
    syncHubItems(dir, "go-live-list", wantedItems(productionKnowledge(FULL)));
    const v = goLiveListView(dir);
    expect(v.items).toHaveLength(9);
    expect(v).toMatchObject({ holding: 7, warning: 2 });
    expect(v.items[0]).toMatchObject({ id: itemId("tag-manager"), holds: true, known: true });
  });
});
