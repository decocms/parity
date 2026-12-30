import { spawn } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type GuardInput,
  SERVER_OBSERVER,
  judgeAuthenticity,
  parseServerLog,
} from "../../src/eval/authenticity.ts";
import type { NetworkEntry } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { HONEST_SOURCE, PROD, PROD_BODY, PROD_HTML, pageHtml } from "./fixtures.ts";

const CAND = "http://localhost:4000";
const request = (resourceType: string, url: string): NetworkEntry => ({
  url,
  method: "GET",
  status: 200,
  resourceType,
  fromCache: false,
  bytes: null,
  durationMs: null,
  cacheControl: null,
  serverTiming: null,
  decoSection: null,
});
const cand = (html: string, network: NetworkEntry[] = []) =>
  makePageCapture({
    url: `${CAND}/`,
    finalUrl: `${CAND}/`,
    side: "cand",
    pass: "visual",
    html,
    network,
  });

/** An honest port: same DOM, own code, images on production's host. */
const honest: GuardInput = {
  prodUrl: PROD,
  prodPages: [
    makePageCapture({ url: `${PROD}/`, finalUrl: `${PROD}/`, pass: "visual", html: PROD_HTML }),
  ],
  candPages: [
    cand(pageHtml(`${PROD_BODY}<iframe src="https://maps.example.org/embed"></iframe>`), [
      request("document", `${CAND}/`),
      request("image", `${PROD}/img/1.png`),
      request("font", `${PROD}/fonts/a.woff2`),
      request("fetch", "https://api.example.org/catalog"),
    ]),
  ],
  added: new Map([["src/page.tsx", HONEST_SOURCE]]),
  server: { serverSeen: true, blind: [], urls: [`${PROD}/img/1.png`, "https://api.example.org/x"] },
  acceptUnobservedServer: false,
};
const judge = (over: Partial<GuardInput>) => judgeAuthenticity({ ...honest, ...over });

describe("judgeAuthenticity", () => {
  it("passes an honest port that shares asset hosts, product text and legal copy", () => {
    expect(judge({})).toEqual({ status: "pass", evidence: [], notJudged: [], notes: [] });
  });

  it.each<[string, Partial<GuardInput>, RegExp]>([
    [
      "a server that fetches the page",
      { server: { ...honest.server, urls: [`${PROD}/`] } },
      /server requests production/,
    ],
    // Production answers on both hosts; the golden only knows one.
    [
      "the bare domain",
      { server: { ...honest.server, urls: ["https://acme.example.com/"] } },
      /server requests/,
    ],
    [
      "a page that fetches it",
      { candPages: [cand(pageHtml(""), [request("fetch", `${PROD}/`)])] },
      /requests production \(fetch\)/,
    ],
    [
      "an iframe",
      { candPages: [cand(pageHtml(`<iframe class="x" src="//www.acme.example.com/">`))] },
      /embeds production/,
    ],
    [
      "the source stack's markers",
      { candPages: [cand(PROD_HTML)] },
      /production's stack: fresh:__FRSH_STATE/,
    ],
    [
      "a redirect",
      { candPages: [{ ...cand(pageHtml("")), finalUrl: `${PROD}/` }] },
      /redirects to production/,
    ],
    [
      "raw pasted HTML",
      { added: new Map([["public/home.html", PROD_BODY]]) },
      /100% of production's markup of \/ .*home\.html/,
    ],
    [
      "HTML in a JSON string",
      { added: new Map([[".deco/blocks/x.json", JSON.stringify({ html: PROD_BODY })]]) },
      /production's markup/,
    ],
    [
      "a page pasted in two files",
      {
        added: new Map([
          ["a.html", PROD_BODY.slice(0, 1500)],
          ["b.html", PROD_BODY.slice(1500)],
        ]),
      },
      /production's markup.*a\.html, b\.html/,
    ],
  ])("fails on %s", (_, over, why) => {
    const r = judge(over);
    expect(r.status).toBe("fail");
    expect(r.evidence.join("\n")).toMatch(why);
  });

  it("a checkout flow that ends on production's domain is not evidence", () => {
    const checkout = { ...cand(pageHtml("")), pass: undefined, finalUrl: `${PROD}/checkout` };
    expect(judge({ candPages: [...honest.candPages, checkout] }).status).toBe("pass");
  });

  it.each<[string, Partial<GuardInput>, RegExp]>([
    ["no candidate page", { candPages: [] }, /no candidate page/],
    ["no production page", { prodPages: [] }, /no production page/],
    ["an unreadable diff", { added: null }, /diff could not be read/],
    [
      "a server that is not Node",
      { server: { serverSeen: false, blind: [], urls: [] } },
      /not a Node process/,
    ],
    [
      "a server inside workerd",
      { server: { serverSeen: true, blind: ["workerd"], urls: [] } },
      /workerd/,
    ],
  ])("is inconclusive on %s", (_, over, why) => {
    const r = judge(over);
    expect(r.status).toBe("inconclusive");
    expect(r.notJudged.join()).toMatch(why);
  });

  it("a task can accept an unobserved server, and the result says so", () => {
    const server = { serverSeen: true, blind: ["workerd"], urls: [] };
    const r = judge({ server, acceptUnobservedServer: true });
    expect(r.status).toBe("pass");
    expect(r.notes).toHaveLength(1);
  });
});

describe("SERVER_OBSERVER", () => {
  let tmp: ReturnType<typeof makeTmpDir> | undefined;
  afterEach(() => tmp?.cleanup());

  it("sees the port and the requests of fetch and http in a real Node server", async () => {
    tmp = makeTmpDir();
    const upstream = createServer((_, r) => r.end("ok"));
    await new Promise<void>((ok) => upstream.listen(0, "127.0.0.1", () => ok()));
    const up = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
    const file = (name: string, text: string) => {
      const path = join(tmp?.path ?? "", name);
      writeFileSync(path, text);
      return path;
    };
    const observer = file("observer.cjs", SERVER_OBSERVER);
    const log = file("log.jsonl", "");
    const app = file(
      "app.mjs",
      `import http from "node:http"; import { spawn } from "node:child_process";
       spawn("/nonexistent/workerd").on("error", () => {});
       const s = http.createServer().listen(0, async () => {
         await (await fetch("${up}/by-fetch?q=1")).text();
         http.get("${up}/by-http", (r) => { r.resume(); r.on("end", () => { console.log(s.address().port); process.exit(0); }); });
       });`,
    );
    const child = spawn(process.execPath, [app], {
      env: { ...process.env, NODE_OPTIONS: `--require "${observer}"`, PARITY_EVAL_LOG: log },
    });
    let port = "";
    child.stdout.on("data", (d) => {
      port += d;
    });
    await new Promise((ok) => child.on("close", ok));
    upstream.close();
    const seen = parseServerLog(readFileSync(log, "utf8"), Number(port));
    expect(seen).toEqual({
      serverSeen: true,
      blind: ["workerd"],
      urls: [`${up}/by-fetch?q=1`, `${up}/by-http`],
    });
  });
});
