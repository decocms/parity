import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { describeApps } from "../../src/commands/store-inventory.ts";
import {
  appBrief,
  appLeaveOutRules,
  appsByHandles,
  appsOfComponent,
  appsView,
  appsViewOf,
  decideApp,
  notCoveredBy,
  notCoveredLine,
  parseAppAnswer,
  settleUndecidedApps,
} from "../../src/migrate/app-decisions.ts";
import {
  type CrawlRecord,
  type Inventory,
  buildInventory,
  inventoryProgress,
  readStructure,
  saveInventory,
  thirdPartyHosts,
} from "../../src/migrate/inventory.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const STORE = "www.acme.example.com";

/** An IO product page: `rows` are [tree path, component], the account is `acme`; `extra` goes in the body. */
function ioPage(rows: Array<[string, string]>, extra = "") {
  const extensions: Record<string, unknown> = {
    "store.product": { blockId: "vtex.store@2.x:store.product" },
  };
  for (const [path, component] of rows) {
    const id = path.slice(path.lastIndexOf("/") + 1);
    extensions[`store.product/${path}`] = { blockId: `acme.theme@1.x:${id}`, component };
  }
  const t = (field: string, json: string) =>
    `<template data-type="json" data-varname="__RUNTIME__"${field}><script>${json}</script></template>`;
  return `<html><body><div class="render-container"></div>
${t("", JSON.stringify({ account: "acme", page: "store.product" }))}
${t(' data-field="extensions"', JSON.stringify(extensions))}
${extra}</body></html>`;
}

/** Invented apps: the store's own footer, a reviews widget inside a native row, a chat nothing loads a script for. */
const PDP = ioPage(
  [
    ["flex-layout.row#product-main", "vtex.flex-layout@0.21.0/FlexLayout"],
    ["flex-layout.row#product-main/reviews-widget", "reviews-vendor.widget@2.3.0/Stars"],
    ["chat-bubble", "chatco.chat@1.0.4/Bubble"],
    ["footer#main", "acme.footer@1.2.0/Footer"],
  ],
  `<script src="https://cdn.reviews-vendor.example/widget.js?store=acme-123"></script>
<script src="https://www.tagmanager.example/gtm.js?id=T-1"></script>
<script src="https://static.acme.example.com/own.js"></script>
<script src="https://acme.vtexassets.com/_v/public/assets/app.js"></script>`,
);

function record(pages: Record<string, string>): CrawlRecord {
  const routes = new Map();
  const reads = new Map();
  for (const [path, html] of Object.entries(pages)) {
    routes.set(path, { kind: "pdp", found: ["sitemap"], linkedFrom: [] });
    const s = readStructure(html);
    reads.set(path, { status: 200, structure: { ...s, hosts: thirdPartyHosts(html, STORE) } });
  }
  return {
    prod: `https://${STORE}`,
    startedAt: "2026-12-01T00:00:00.000Z",
    finishedAt: "2026-12-01T00:01:00.000Z",
    bounds: { maxMs: 1, concurrency: 1, delayMs: 0, sample: 5, maxOther: 40, maxPages: 200 },
    sitemaps: { found: 1, read: 1, failed: [], urls: 2 },
    outOfScope: 0,
    routes,
    reads,
  };
}

const byId = (inv: Inventory) => new Map(appsViewOf(inv).apps.map((a) => [a.id, a]));

describe("the store's apps, read from outside", () => {
  it("lists each app with its kind, pages, sections and evidence, and a script host joins its app", () => {
    const inv = buildInventory(record({ "/a/p": PDP, "/b/p": PDP }));
    expect(inv.appsRead).toEqual({ state: "read" });
    const apps = byId(inv);
    // flex-layout, reviews, chat, footer, the tag manager: own and platform hosts are no app.
    expect(apps.size).toBe(5);
    expect([...apps.keys()].sort()).toEqual([
      "acme.footer@1.x",
      "chatco.chat@1.x",
      "reviews-vendor.widget@2.x",
      "tagmanager.example",
      "vtex.flex-layout@0.x",
    ]);
    const reviews = apps.get("reviews-vendor.widget@2.x");
    expect(reviews).toMatchObject({
      kind: "third-party",
      pages: ["/a/p", "/b/p"],
      sections: ["flex-layout.row#product-main"],
    });
    expect(reviews?.evidence).toEqual([
      "block tree: reviews-vendor.widget@2.x in flex-layout.row#product-main",
      "script: https://cdn.reviews-vendor.example/widget.js?store=acme-123",
    ]);
    expect(apps.get("acme.footer@1.x")?.kind).toBe("own");
    expect(apps.get("vtex.flex-layout@0.x")?.kind).toBe("native");
    expect(apps.get("tagmanager.example")).toMatchObject({ kind: "third-party", sections: [] });
  });

  it("suggests by kind, never leave-out, and leaves an app nothing explains undecided", () => {
    const apps = byId(buildInventory(record({ "/a/p": PDP })));
    expect(apps.size).toBe(5);
    const d = (id: string) => [apps.get(id)?.decision, apps.get(id)?.by];
    expect(d("acme.footer@1.x")).toEqual(["port", "suggested"]);
    expect(d("vtex.flex-layout@0.x")).toEqual(["port", "suggested"]);
    expect(d("reviews-vendor.widget@2.x")).toEqual(["reuse", "suggested"]);
    expect(d("tagmanager.example")).toEqual(["reuse", "suggested"]);
    expect(d("chatco.chat@1.x")).toEqual([null, null]);
    expect(apps.get("reviews-vendor.widget@2.x")?.how).toContain(
      "https://cdn.reviews-vendor.example/widget.js?store=acme-123",
    );
    expect([...apps.values()].some((a) => a.decision === "leave-out")).toBe(false);
  });

  it("a store whose block tree could not be read says 'not read', never 'no apps' (false positive)", () => {
    // A page with no platform markup: its sections are read from landmarks, its apps from nowhere.
    const plain = `<html><body><header><a href="/">Acme</a></header><main><section class="hero"><p>Hi</p></section></main><footer><p>f</p></footer></body></html>`;
    const inv = buildInventory(record({ "/a/p": plain }));
    expect(inv.apps).toEqual([]);
    expect(inv.appsRead?.state).toBe("not-read");
    const view = appsViewOf(inv);
    expect(view.state).toBe("not-read");
    const text = describeApps(view).join("\n");
    expect(text).toContain("block tree NOT READ");
    expect(text).not.toMatch(/apps 0/);
    // An inventory written before the field, with no app of a block: not read either.
    const { appsRead: _, ...old } = inv;
    expect(appsViewOf(old as Inventory).state).toBe("not-read");
  });

  it("a tree that was read and names no app is a read, said so", () => {
    const inv = buildInventory(record({ "/a/p": PDP }));
    const empty = { ...inv, apps: [] };
    expect(describeApps(appsViewOf(empty))).toEqual([
      "apps 0: the block tree was read and names no app",
    ]);
  });
});

// What a page's server HTML mentions is not what it loads. Each of these was listed as a "third party to reuse": a
// monitoring agent's placeholder host and its documentation link, a tag's help page in a comment, the store's own
// support site on another suffix, a page a script navigates to.
describe("third-party hosts are what the page loads", () => {
  const store = "www.acme.com.br";
  const page = `<html><body>
<script>
  // Tag manager: https://developers.search.example/tag-manager/quickstart
  (function(w,d,s,l,i){var j=d.createElement(s);j.async=true;j.src='https://www.tagmanager.example/gtm.js?id='+i;d.head.appendChild(j);})(window,document,'script','dataLayer','T-1');
  !function(f,b,e,v){var t=b.createElement(e);t.src=v;b.head.appendChild(t)}(window,document,'script','https://connect.social.example/en_US/events.js');
  /* see https://code.example/monitor/agent/blob/main/docs/warning-codes.md */
  function setPageViewName(n,h){return (h||"http://custom.transaction")+"/"+n}
  console.warn("Monitor warning, see https://code.example/monitor/docs/codes.md");
  document.querySelector(".help").onclick=function(){window.location="https://pt-br.support.acme.com/app/rsa"};
  if (x) window.location.href = "https://www.campaign-site.example/";
  fetch("https://api.reviews.example/v1/score", { method: "POST" });
  var agent = "https://js-agent.monitor.example/" + version;
</script>
<script src="https://cdn.acme.com/own.js"></script>
<iframe src="https://player.video.example/embed/1"></iframe>
<img src="https://pixel.ads.example/tr?id=1" />
</body></html>`;
  const hosts = thirdPartyHosts(page, store);
  const names = hosts.map((h) => h.host).sort();

  it("keeps every host a script, a frame, an image or a script's own call loads (a real third party is still found)", () => {
    expect(hosts.length).toBe(6);
    expect(names).toEqual([
      "api.reviews.example",
      "connect.social.example",
      "js-agent.monitor.example",
      "pixel.ads.example",
      "player.video.example",
      "www.tagmanager.example",
    ]);
  });
  it("drops comments, messages, placeholder hosts, navigations and the store's own domains (false positives)", () => {
    for (const no of [
      "developers.search.example",
      "code.example",
      "custom.transaction",
      "pt-br.support.acme.com",
      "www.campaign-site.example",
      "cdn.acme.com",
    ])
      expect(names).not.toContain(no);
  });
});

describe("deciding", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const state = (v: Record<string, unknown>) =>
    writeFileSync(join(dir, "migration.json"), JSON.stringify(v));
  beforeEach(() => {
    tmp = makeTmpDir("app-decisions-");
    dir = tmp.path;
    saveInventory(dir, buildInventory(record({ "/a/p": PDP })));
    state({ autonomy: { decisions: "owner" } });
  });
  afterEach(() => tmp.cleanup());

  it("the undecided apps of the whole store are ONE question, asked once", () => {
    const first = settleUndecidedApps(dir);
    expect(first.asked).toMatch(/^q-inventory-apps-/);
    expect(settleUndecidedApps(dir)).toEqual({ open: first.asked });
    const qs = readQuestions(dir);
    expect(qs.length).toBe(1);
    expect(qs[0]?.question).toContain("chatco.chat@1.x");
    expect(qs[0]?.options).toEqual(["reuse", "port", "leave-out"]);
  });

  it("an answer per app decides it, as the owner's", () => {
    const { asked } = settleUndecidedApps(dir);
    expect(
      answerQuestion(dir, asked as string, "chatco.chat@1.x=leave-out: the new site drops the chat")
        .ok,
    ).toBe(true);
    const chat = appsView(dir).apps.find((a) => a.id === "chatco.chat@1.x");
    expect(chat).toMatchObject({
      decision: "leave-out",
      by: "owner",
      why: "the new site drops the chat",
      excludes: ["chat-bubble"],
    });
    expect(appsView(dir).undecided).toEqual([]);
    expect(settleUndecidedApps(dir)).toEqual({});
  });

  it("delegated: the hub decides port and records it; it never leaves out on its own", () => {
    state({ autonomy: { decisions: "delegated" } });
    expect(settleUndecidedApps(dir)).toEqual({ decided: ["chatco.chat@1.x"] });
    expect(readQuestions(dir)).toEqual([]);
    const chat = appsView(dir).apps.find((a) => a.id === "chatco.chat@1.x");
    expect(chat).toMatchObject({ decision: "port", by: "delegated" });
    const s = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    expect(s.decisions).toEqual([
      expect.objectContaining({ surface: "app", app: "chatco.chat@1.x", delegated: true }),
    ]);
    expect(() =>
      decideApp(dir, "acme.footer@1.x", "leave-out", { why: "x", delegated: true, by: "hub" }),
    ).toThrow(/owner's/);
  });

  it("leave-out needs a reason; a delegated decision without the grant is refused", () => {
    expect(() =>
      decideApp(dir, "acme.footer@1.x", "leave-out", { delegated: false, by: "cockpit" }),
    ).toThrow(/reason/);
    expect(() =>
      decideApp(dir, "acme.footer@1.x", "port", { delegated: true, by: "agent" }),
    ).toThrow(/refused/);
    expect(() => decideApp(dir, "nope.app@1.x", "port", { delegated: false, by: "x" })).toThrow(
      /no app/,
    );
  });

  it("a left-out app takes only the sections it ships out of the score, and the score says which", () => {
    decideApp(dir, "acme.footer@1.x", "leave-out", {
      why: "the new site has its own footer",
      delegated: false,
      by: "cockpit",
    });
    // Nested in a native row: leaving the row out would drop what the others draw there.
    decideApp(dir, "reviews-vendor.widget@2.x", "leave-out", {
      why: "dropped",
      delegated: false,
      by: "cockpit",
    });
    const view = appsView(dir);
    expect(appLeaveOutRules(view)).toEqual([
      {
        match: "footer#main",
        note: "app acme.footer@1.x left out: the new site has its own footer",
      },
    ]);
    const off = notCoveredBy(view);
    expect(off.length).toBe(1);
    expect(notCoveredLine(off)).toBe(
      "does not cover: footer#main (app acme.footer@1.x: the new site has its own footer)",
    );
    const inv = buildInventory(record({ "/a/p": PDP }));
    const plan = { pages: [{ path: "/a/p", kind: "pdp" }], components: [] } as never;
    const t = inventoryProgress(inv, plan, new Map(), off).templates[0];
    expect(t?.notCovered).toEqual(off);
    expect(t?.leftOut).toEqual([
      expect.objectContaining({ section: "footer#main", status: "app left out" }),
    ]);
  });

  it("the porter is told which app a component comes from, and a reuse is integrated, not copied", () => {
    const view = appsView(dir);
    const inv = buildInventory(record({ "/a/p": PDP }));
    const row = appsOfComponent(view, inv, ["flex-layout.row#product-main"]);
    expect(row.length).toBe(1);
    const line = appBrief(row[0]?.app as never, row[0]?.nested);
    expect(line).toContain("it contains reviews-vendor.widget@2.x (third-party), decision reuse");
    expect(line).toContain("never copy its rendered markup");
    expect(line).toContain("https://cdn.reviews-vendor.example/widget.js?store=acme-123");
    // A native section with no app of a third party in it: nothing to add.
    expect(appsOfComponent(view, inv, ["nothing-here"])).toEqual([]);
  });

  it("a row the DOM named is joined to its app by the CSS handles of its markup (#908)", () => {
    const view = appsView(dir);
    // Named `reviews` by the capture's heuristic, never `reviews-widget`: only the classes IO rendered say whose it is.
    const html = `<section class="reviews-vendor-widget-2-x-container vtex-flex-layout-0-x-flexRow"><h3>Reviews</h3></section>`;
    const said = (h: string) => appsByHandles(view, h).map((a) => [a.app.id, a.nested]);
    expect(said(html)).toEqual([["reviews-vendor.widget@2.x", false]]);
    // A shelf that holds the widget is not the widget: "do not build" the app must not drop the shelf.
    const shelf = `<div class="vtex-flex-layout-0-x-flexRow"><h2>Shelf</h2>${html}</div>`;
    expect(said(shelf)).toEqual([["reviews-vendor.widget@2.x", true]]);
    const row = appsByHandles(view, shelf)[0]?.app;
    expect(row && appBrief({ ...row, decision: "leave-out", why: "gone" }, true)).toContain(
      "build the rest of the component",
    );
    // False positives: a native app's handle adds nothing, nor does an app's name in the text, nor another major.
    expect(
      appsByHandles(
        view,
        `<div class="vtex-flex-layout-0-x-flexRow">reviews-vendor-widget-2-x-</div>`,
      ),
    ).toEqual([]);
    expect(appsByHandles(view, `<div class="reviews-vendor-widget-3-x-container"></div>`)).toEqual(
      [],
    );
  });
});

describe("answers", () => {
  it("one word covers every app listed; a line names one; an app not listed is ignored", () => {
    expect([...parseAppAnswer("port", ["a@1.x", "b@1.x"]).keys()]).toEqual(["a@1.x", "b@1.x"]);
    const m = parseAppAnswer("a@1.x=reuse\nz@1.x=port; b@1.x = leave-out: gone", [
      "a@1.x",
      "b@1.x",
    ]);
    expect([...m.entries()]).toEqual([
      ["a@1.x", { decision: "reuse", why: "" }],
      ["b@1.x", { decision: "leave-out", why: "gone" }],
    ]);
  });
});
