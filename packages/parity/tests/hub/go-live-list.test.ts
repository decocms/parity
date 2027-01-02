import { mkdirSync, readFileSync, utimesSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { TAG_CARD, syncGoLiveList } from "../../src/hub/go-live-list.ts";
import { checklistFile, recordItem } from "../../src/qa/checklist.ts";
import { itemId } from "../../src/qa/go-live-list.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), typeof v === "string" ? v : JSON.stringify(v));
};
const read = (name: string) => JSON.parse(readFileSync(join(dir, name), "utf8"));
const page = (path: string, status = "pending") => ({
  path,
  kind: "content",
  status,
  components: [],
});
const inventory = (hosts: Array<{ host: string; url: string }>, status = "complete") => ({
  ...{
    version: 1,
    prod: "https://shop.example.com",
    finishedAt: "2027-01-01T01:00:00Z",
    platform: "vtex",
    status,
  },
  kinds: { home: { routes: 1, requested: 1, read: 1 }, pdp: { routes: 1, requested: 1, read: 1 } },
  apps: hosts.map((h) => ({
    vendor: h.host,
    name: h.host,
    origin: "third-party",
    hosts: [{ ...h, kind: "script" }],
  })),
  routes: [],
  sections: [],
  attention: [],
});
const GTM = {
  host: "www.googletagmanager.com",
  url: "https://www.googletagmanager.com/gtm.js?id=GTM-ABC123",
};
/** The next call reads again only what changed on disk: make the change visible to a stat in the same millisecond. */
const touch = (name: string) => {
  const t = new Date(Date.now() + 5000);
  utimesSync(join(dir, name), t, t);
};

beforeEach(() => {
  tmp = makeTmpDir("golist-hub-");
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
    source: { kind: "live-only", label: "Live", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: [page("/old", "skipped"), page("/c"), page("/", "done")],
    components: [],
  });
  put("migration.json", {
    ...{ phase: "fix", round: 2 },
    source: { prodUrl: "https://www.shop.example.com" },
    parity: { preview: "http://localhost:3000", target: 95 },
    queue: [],
  });
});
afterEach(() => tmp.cleanup());

describe("the go-live list in a run the hub conducts", () => {
  it("writes the list and puts the tag manager on the queue once, on the home page, loading only on the real address", () => {
    put("inventory.json", inventory([GTM]));
    const r = syncGoLiveList({ dir });
    expect(r?.card).toBe(TAG_CARD);
    expect(r?.added).toEqual([
      itemId("tag-manager"),
      itemId("purchase"),
      itemId("indexing"),
      itemId("speed"),
      itemId("deco-analytics"),
    ]);
    const queue = read("migration.json").queue;
    expect(queue).toHaveLength(1);
    expect(queue[0]).toMatchObject({
      id: TAG_CARD,
      from: "go-live-list",
      severity: "high",
      status: "todo",
      page: "/",
      round: 2,
    });
    const [file] = queue[0].findings.split("#");
    const issue = read(file).issues[0];
    expect(issue.summary).toContain("GTM-ABC123");
    expect(issue.details).toContain(
      "only on the store's real address (shop.example.com and www.shop.example.com)",
    );
    expect(issue.details).toContain("never on localhost, a preview or any deploy URL");
    expect(issue.details).toContain("changes no page's score");
    expect(issue.verify).toBe(
      "parity probe --cand http://localhost:3000 --page / --requests --match googletagmanager",
    );
    // Nothing changed: nothing is read again.
    expect(syncGoLiveList({ dir })).toBeNull();
    // Something changed: read again, and the card is not put twice.
    touch("migration.json");
    expect(syncGoLiveList({ dir })?.card).toBeUndefined();
    expect(read("migration.json").queue).toHaveLength(1);
  });

  it("an optimize run gets the list and no card: its live site already loads the tag manager", () => {
    put("inventory.json", inventory([GTM]));
    put("migration.json", { ...read("migration.json"), kind: "optimize" });
    const r = syncGoLiveList({ dir });
    expect(r?.added).toContain(itemId("tag-manager"));
    expect(r?.card).toBeUndefined();
    expect(read("migration.json").queue).toEqual([]);
  });

  it("production not read: every item it decides says it could not tell, and no card is put (false positive)", () => {
    const r = syncGoLiveList({ dir });
    expect(r?.added).toHaveLength(9);
    expect(r?.card).toBeUndefined();
    expect(read("migration.json").queue).toEqual([]);
    const items = JSON.parse(readFileSync(checklistFile(dir), "utf8")).items;
    expect(items).toHaveLength(9);
    const known = items.filter((i: { known: boolean }) => i.known !== false);
    expect(known.map((i: { id: string }) => i.id)).toEqual([itemId("deco-analytics")]);
  });

  it("a store with no tag manager gets no tag manager item and no card (false positive)", () => {
    put(
      "inventory.json",
      inventory([{ host: "www.google.com", url: "https://www.google.com/recaptcha/api.js" }]),
    );
    const r = syncGoLiveList({ dir });
    expect(r?.added).not.toContain(itemId("tag-manager"));
    expect(r?.card).toBeUndefined();
    expect(read("migration.json").queue).toEqual([]);
  });

  it("a migration already running: its plan and a person's verdicts stay, and the card follows the production reading", () => {
    syncGoLiveList({ dir });
    recordItem(dir, itemId("chat"), { status: "fail", note: "o widget não abre", by: "ana" });
    const plan = readFileSync(join(dir, "migration-plan.json"), "utf8");
    put("inventory.json", inventory([GTM], "partial"));
    const r = syncGoLiveList({ dir });
    expect(r?.card).toBe(TAG_CARD);
    expect(readFileSync(join(dir, "migration-plan.json"), "utf8")).toBe(plan);
    const chat = JSON.parse(readFileSync(checklistFile(dir), "utf8")).items.find(
      (i: { id: string }) => i.id === itemId("chat"),
    );
    expect(chat).toMatchObject({
      status: "fail",
      note: "o widget não abre",
      by: "ana",
      known: false,
    });
  });

  it("waits for a candidate before the card, and puts it once one is recorded", () => {
    put("inventory.json", inventory([GTM]));
    put("migration.json", { ...read("migration.json"), parity: { target: 95 } });
    expect(syncGoLiveList({ dir })?.card).toBeUndefined();
    put("migration.json", {
      ...read("migration.json"),
      parity: { preview: "https://cand.example.com", target: 95 },
    });
    touch("migration.json");
    expect(syncGoLiveList({ dir })?.card).toBe(TAG_CARD);
  });
});
