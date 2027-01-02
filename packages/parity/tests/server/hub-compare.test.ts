import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type IncomingHttpHeaders, type Server, createServer, request } from "node:http";
import { createServer as createTls } from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { type Browser, type Frame, type Page, chromium } from "playwright";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { compareAddress } from "../../src/server/hub-compare.ts";
import { type HubOptions, startHub } from "../../src/server/hub.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const MIN = 60_000;
const A = { id: "org_example", slug: "acme", name: "Acme" };
const B = { id: "org_b", slug: "store-b", name: "Store B" };

const listen = async (s: Server) => {
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  return (s.address() as AddressInfo).port;
};
const freePort = async () => {
  const s = createServer();
  const port = await listen(s);
  await new Promise((r) => s.close(r));
  return port;
};

/** A browser's cookie rules over node:http: one jar per host, whatever the port, and no redirect followed. */
class Client {
  jars = new Map<string, Map<string, string>>();
  constructor(readonly hub: string) {}
  ask(at: string, headers: Record<string, string> = {}, method = "GET", body = "") {
    const url = new URL(at, this.hub);
    const jar = this.jars.get(url.hostname) ?? new Map<string, string>();
    this.jars.set(url.hostname, jar);
    return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>(
      (done, fail) => {
        const req = request(
          {
            // Any `*.localhost` is this machine to a browser; not to every resolver.
            host: "127.0.0.1",
            port: url.port,
            path: url.pathname + url.search,
            method,
            headers: {
              host: url.host,
              cookie: [...jar].map(([k, v]) => `${k}=${v}`).join("; "),
              ...headers,
            },
          },
          async (r) => {
            let text = "";
            for await (const c of r) text += c;
            for (const c of r.headers["set-cookie"] ?? []) {
              const [k, v] = (c.split(";")[0] as string).split("=") as [string, string];
              if (/Max-Age=0/.test(c)) jar.delete(k);
              else jar.set(k, v);
            }
            done({ status: r.statusCode ?? 0, headers: r.headers, body: text });
          },
        );
        req.on("error", fail).end(body);
      },
    );
  }
  /** Follows the sign-in through Studio, which signs its `user` in without a page. */
  async signIn() {
    let at: string | undefined = "/auth/login";
    for (let n = 0; at && n < 3; n++) at = (await this.ask(at)).headers.location;
  }
  /** What the app's page does: the pane route, as a same-origin navigation. The answer is where the pane is. */
  async grant(mig: string, url: string) {
    const r = await this.ask(`/m/${mig}/api/pane?url=${encodeURIComponent(url)}`, {
      "sec-fetch-site": "same-origin",
    });
    return r.headers.location ?? "";
  }
  /** The grant, traded: the address of the proxied page, not opened yet. */
  async open(mig: string, url: string) {
    const at = await this.grant(mig, url);
    const r = await this.ask(at);
    return r.headers.location ? new URL(r.headers.location, at).href : "";
  }
  post = (at: string, body: unknown) =>
    this.ask(
      at,
      { origin: this.hub, "content-type": "application/json" },
      "POST",
      JSON.stringify(body),
    );
}

describe("hub: the compared sites on an origin of their own", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let studio: Awaited<ReturnType<typeof fakeStudio>>;
  let hub: Awaited<ReturnType<typeof startHub>> | undefined;
  let clock: number;
  let c: Client;
  let port: number;
  /** One site per migration, and what each was asked. */
  const sites: Server[] = [];
  let seen: Array<{ url: string; method: string; headers: IncomingHttpHeaders; body: string }>;
  let page: string;
  const site = async (name: string) => {
    const s = createServer(async (req, res) => {
      let body = "";
      for await (const x of req) body += x;
      seen.push({ url: req.url ?? "", method: req.method ?? "", headers: req.headers, body });
      if (req.url === "/away")
        return void res.writeHead(302, { location: `${studio.url}/nowhere` }).end();
      if (req.url === "/sw.js")
        return void res.writeHead(200, { "content-type": "text/javascript" }).end("");
      res.writeHead(200, {
        "content-type": "text/html",
        "access-control-allow-origin": "https://evil.example",
        "access-control-allow-credentials": "true",
        "service-worker-allowed": "/",
        "x-frame-options": "DENY",
        "set-cookie": [
          "sid=1; Domain=example.com; Path=/; HttpOnly; SameSite=Strict",
          "__Host-parity_hub_session=x; Path=/",
        ],
      });
      res.end(`<html><head><title>${name}</title></head><body>${name}${page}</body></html>`);
    });
    sites.push(s);
    return `http://127.0.0.1:${await listen(s)}/`;
  };
  const migration = async (id: string, orgId: string) => {
    const dir = join(tmp.path, id, ".parity");
    mkdirSync(dir, { recursive: true });
    const candUrl = await site(id);
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix" }));
    writeFileSync(join(dir, "events.jsonl"), "");
    return { id, dir, orgId, candUrl };
  };
  const start = async (o: Partial<HubOptions> = {}, org = A.id) => {
    port = o.port || (await freePort());
    hub = await startHub({
      port,
      uiDir: join(tmp.path, "ui"),
      chatDir: join(tmp.path, "chat"),
      chatStateFile: join(tmp.path, "chat.json"),
      notifyFile: join(tmp.path, "notified.json"),
      draftsDir: join(tmp.path, "drafts"),
      compareUrl: `http://*.localhost:${port}`,
      signIn: { org, studioUrl: studio.url, admins: ["ana@example.com"], now: () => clock },
      ...o,
    });
    c = new Client(hub.url);
  };
  beforeEach(async () => {
    tmp = makeTmpDir("hub-compare-");
    mkdirSync(join(tmp.path, "ui"));
    writeFileSync(join(tmp.path, "ui", "index.html"), "<html><body>APP</body></html>");
    clock = Date.now();
    seen = [];
    page = "";
    vi.spyOn(console, "error").mockImplementation(() => {});
    studio = await fakeStudio();
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    await hub?.close();
    hub = undefined;
    await studio.close();
    for (const s of sites.splice(0)) {
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
    tmp.cleanup();
  });

  it("refuses an address where the browser would share the session, or none at all", async () => {
    const no: Array<[string, string, string]> = [
      ["http://127.0.0.1:4401", "http://127.0.0.1:4400", "cookies ignore the port"],
      ["https://hub.example.com:8443", "https://hub.example.com", "cookies ignore the port"],
      ["https://hub.example.com.", "https://hub.example.com", "cookies ignore the port"],
      ["http://*.localhost:4400", "http://localhost:4400", "could set cookies"],
      ["http://compare.example.com", "https://hub.example.com", "must use https"],
      ["http://compare.example.com", "http://127.0.0.1:4400", "must be https"],
      ["https://compare.example.com", "http://127.0.0.1:4400", "must use http"],
      ["https://compare.example.com/panes", "https://hub.example.com", "must be an origin"],
      ["https://a.*.example.com", "https://hub.example.com", "must be an origin"],
      ["https://*.*.example.com", "https://hub.example.com", "must be an origin"],
      ["https://u:p@compare.example.com", "https://hub.example.com", "must be an origin"],
      ["", "https://hub.example.com", "must be an origin"],
    ];
    for (const [url, at, why] of no) expect(() => compareAddress(url, at), url).toThrow(why);

    const wild = compareAddress("https://*.example.com", "https://hub.example.com");
    expect([wild.origin("k"), wild.source]).toEqual([
      "https://k.example.com",
      "https://*.example.com",
    ]);
    expect(
      ["k.example.com", "a.k.example.com", ".example.com", "example.com"].map(wild.names),
    ).toEqual([true, false, false, false]);
    const one = compareAddress("https://compare.example.com/", "https://example.com");
    expect([one.origin("k"), one.source, one.names("compare.example.com")]).toEqual([
      "https://compare.example.com",
      "https://compare.example.com",
      true,
    ]);

    const migrations = [await migration("alpha", A.id)];
    const p = await freePort();
    const one2 = `http://localhost:${p}`;
    await expect(
      start({ migrations, port: p, compareUrl: one2 }, `${A.id},${B.id}`),
    ).rejects.toThrow("several organizations");
    await expect(
      start({ migrations, port: p, compareUrl: one2, signIn: undefined }),
    ).rejects.toThrow("--sign-in-org");
    await expect(start({ migrations, port: p, compareUrl: "http://localhost:1" })).rejects.toThrow(
      "the hub's own port",
    );
  });

  it("opens a pane with nothing of the hub in its URL, and passes nothing of the hub to the site", async () => {
    const alpha = await migration("alpha", A.id);
    await start({ migrations: [alpha] });
    await c.signIn();
    expect((await c.ask("/auth/session")).body).toContain('"compare":true');
    const { origin } = JSON.parse(
      (await c.ask("/api/pane", { "sec-fetch-site": "same-origin" })).body,
    );
    expect(origin).toBe(`http://*.localhost:${port}`);
    expect((await c.ask("/")).headers["content-security-policy"]).toContain(
      `frame-src 'self' http://*.localhost:${port};`,
    );
    // The hub's own origin still refuses to serve a compared site, and points at none.
    const refused = await c.ask(`/proxy?url=${encodeURIComponent(alpha.candUrl)}`);
    expect([refused.status, JSON.parse(refused.body).code]).toEqual([403, "proxy"]);

    const at = await c.grant("alpha", alpha.candUrl);
    expect(new URL(at).origin).toMatch(
      new RegExp(`^http://[0-9a-f]{32}\\.localhost:${port}$`),
    );
    const entered = await c.ask(at);
    expect(entered.headers["referrer-policy"]).toBe("no-referrer");
    expect(entered.headers["set-cookie"]).toEqual([
      expect.stringMatching(
        /^parity_hub_pane_[0-9a-f]{32}=[\w-]{43}; HttpOnly; Secure; SameSite=None; Partitioned; Path=\/$/,
      ),
    ]);
    const open = new URL(entered.headers.location as string, at).href;
    expect(open).toBe(`${new URL(at).origin}/`); // the site's own address, on that host
    const secrets = [
      new URL(at).searchParams.get("grant") as string,
      ...[...c.jars.values()].flatMap((j) => [...j.values()]),
    ];
    expect(secrets).toHaveLength(3); // the grant, the session and the pane's cookie
    const proxied = await c.ask(open, {
      "cf-access-jwt-assertion": "jwt",
      "x-forwarded-email": "ana@example.com",
      cookie: `${[...(c.jars.get(new URL(at).hostname) ?? [])].map((x) => x.join("=")).join("; ")}; CF_Authorization=jwt; cart=1`,
    });
    expect(proxied.status).toBe(200);
    expect(proxied.body).toContain("<title>alpha</title>");
    expect(seen).toHaveLength(1);
    expect(seen[0]?.headers.cookie).toBe("cart=1");
    const visible = JSON.stringify([seen, proxied, open]);
    for (const s of [...secrets, "jwt", "ana@example.com", "alpha/api", `${hub?.url}/m/`])
      expect(visible, s).not.toContain(s);
    // Ours, not the site's: who may frame it, and no CORS grant.
    expect(proxied.headers["content-security-policy"]).toBe(`frame-ancestors 'self' ${hub?.url}`);
    for (const h of [
      "access-control-allow-origin",
      "access-control-allow-credentials",
      "service-worker-allowed",
      "x-frame-options",
    ])
      expect(proxied.headers[h], h).toBeUndefined();
    // The site's cookie survives in a cross-site frame, on the site's own path; one named like the hub's is dropped.
    expect(proxied.headers["set-cookie"]).toEqual([
      "sid=1; Path=/; HttpOnly; Secure; SameSite=None; Partitioned",
    ]);
  });

  it("a live preview the hub runs opens on the panes' origin only, walked to its component and outlined", async () => {
    const alpha = await migration("alpha", A.id);
    const live = await site("live-preview");
    await start({ migrations: [alpha] });
    await c.signIn();
    const pane = (q: string) => c.open("alpha", `${live}${q}`);
    // Not on record: the proxy does not know it, whoever asks.
    const unknown = await c.ask(await pane(""));
    expect([unknown.status, unknown.body]).toEqual([403, "host not allowed"]);
    writeFileSync(
      join(alpha.dir, "previews.json"),
      JSON.stringify({
        previews: [
          {
            key: "live",
            kind: "live",
            url: live.slice(0, -1),
            port: 1,
            pid: process.pid,
            cwd: process.cwd(),
            log: "",
            at: "",
          },
        ],
      }),
    );
    const at = await c.ask(
      `/m/alpha/api/pane?url=${encodeURIComponent(live)}&scrollTo=${encodeURIComponent("#newsletter")}`,
      { "sec-fetch-site": "same-origin" },
    );
    const entered = await c.ask(at.headers.location as string);
    const open = new URL(entered.headers.location as string, at.headers.location as string).href;
    expect(new URL(open).hostname).toMatch(/^[0-9a-f]{32}\.localhost$/);
    const proxied = await c.ask(open);
    expect(proxied.status).toBe(200);
    expect(proxied.body).toContain("<title>live-preview</title>");
    // Walked down to it (it may be lazy) and outlined for as long as the page is open.
    expect(proxied.body).toContain('var S="#newsletter"');
    // Never on the hub's own origin, where the session is.
    const refused = await c.ask(`/m/alpha/proxy?url=${encodeURIComponent(live)}`);
    expect(refused.status).toBe(403);
  });

  it("a used, expired, forged or moved grant opens nothing, and none works on the hub", async () => {
    const [alpha, beta] = [await migration("alpha", A.id), await migration("beta", A.id)];
    await start({ migrations: [alpha, beta] });
    await c.signIn();
    const fresh = () => new Client(c.hub); // a browser with no pane cookie
    const grant = () => c.grant("alpha", alpha.candUrl);

    const used = await grant();
    expect((await fresh().ask(used)).status).toBe(302);
    expect((await fresh().ask(used)).status).toBe(403);

    const old = await grant();
    clock += MIN;
    expect((await fresh().ask(old)).status).toBe(403);

    for (const g of ["", "x", "0".repeat(43)]) {
      const u = new URL(await grant());
      u.searchParams.set("grant", g);
      expect((await fresh().ask(u.href)).status, g).toBe(403);
    }
    // alpha's grant at beta's address: its host and path, then its path on alpha's host.
    const other = new URL(await c.grant("beta", beta.candUrl));
    for (const host of [other.host, new URL(await grant()).host]) {
      const u = new URL(await grant());
      u.host = host;
      u.pathname = other.pathname;
      expect([403, 404], host).toContain((await fresh().ask(u.href)).status);
    }
    // On the hub's origin it is a path like any other, for someone signed in and for someone who is not.
    const u = new URL(await grant());
    expect((await c.ask(u.pathname + u.search)).status).toBe(404);
    expect((await fresh().ask(u.pathname + u.search)).status).toBe(401);
    const cookie = (await fresh().ask(await grant())).headers["set-cookie"]?.[0]?.split(
      ";",
    )[0] as string;
    expect((await fresh().ask("/m/alpha/api/hub", { cookie })).status).toBe(401);
    expect(seen).toEqual([]); // no site was asked for anything
  });

  it("alpha's cookie opens alpha only, also where the migrations share one origin", async () => {
    const [alpha, beta] = [await migration("alpha", A.id), await migration("beta", A.id)];
    const p = await freePort();
    await start({ migrations: [alpha, beta], port: p, compareUrl: `http://localhost:${p}` });
    await c.signIn();
    const a = await c.open("alpha", alpha.candUrl);
    const b = await c.grant("beta", beta.candUrl);
    expect(new URL(a).origin).toBe(new URL(b).origin);
    expect((await c.ask(a)).status).toBe(200);
    const [ka, kb] = [a, b].map((x) => /\/c\/([0-9a-f]+)/.exec(x)?.[1] as string) as [
      string,
      string,
    ];
    expect((await c.ask(a.replace(ka, kb))).status).toBe(403);
    // The same value under beta's cookie name: it is the record that says which migration.
    const jar = c.jars.get("localhost") as Map<string, string>;
    jar.set(`parity_hub_pane_${kb}`, jar.get(`parity_hub_pane_${ka}`) as string);
    expect((await c.ask(a.replace(ka, kb))).status).toBe(403);
    // Beta's site is not one alpha's pane may fetch.
    const swapped = new URL(a);
    swapped.searchParams.set("url", beta.candUrl);
    expect([(await c.ask(swapped.href)).status, seen.length]).toEqual([403, 1]);
  });

  it("a pane and a grant end with the session, with the membership, and at a switch of organization for good", async () => {
    const [alpha, zebra] = [await migration("alpha", A.id), await migration("zebra", B.id)];
    studio.orgs = [A, B];
    await start({ migrations: [alpha, zebra] }, `${A.id},${B.id}`);
    await c.signIn();
    const opened = async () => {
      const at = await c.open("alpha", alpha.candUrl);
      expect((await c.ask(at)).status).toBe(200);
      return [at, await c.grant("alpha", alpha.candUrl)] as const;
    };
    const dead = async ([at, grant]: readonly [string, string], why: string) => {
      const before = seen.length;
      expect([(await c.ask(at)).status, (await c.ask(grant)).status, seen.length], why).toEqual([
        403,
        403,
        before,
      ]);
    };
    const first = await opened();
    expect((await c.post("/auth/org", { org: B.id })).status).toBe(200);
    await dead(first, "switched");
    // Zebra's pane now works, and alpha is not there to be asked for.
    expect((await c.ask(await c.open("zebra", zebra.candUrl))).body).toContain(
      "<title>zebra</title>",
    );
    expect(await c.grant("alpha", alpha.candUrl)).toBe("");
    expect((await c.post("/auth/org", { org: A.id })).status).toBe(200);
    await dead(first, "switched back");

    const second = await opened();
    studio.orgs = [B];
    clock += 5 * MIN;
    await dead(second, "removed from the organization");
    studio.orgs = [A, B];
    await c.signIn();
    const third = await opened();
    expect((await c.post("/auth/logout", {})).status).toBe(200);
    await dead(third, "signed out");
  });

  it("someone of another organization gets nothing of alpha: no origin, no grant, no pane", async () => {
    const [alpha, zebra] = [await migration("alpha", A.id), await migration("zebra", B.id)];
    await start({ migrations: [alpha, zebra] }, `${A.id},${B.id}`);
    await c.signIn();
    const at = await c.open("alpha", alpha.candUrl);
    studio.orgs = [B];
    const other = new Client(c.hub);
    await other.signIn();
    for (const q of ["", `?url=${encodeURIComponent(alpha.candUrl)}`]) {
      const [real, none] = await Promise.all(
        ["alpha", "nope"].map((id) =>
          other.ask(`/m/${id}/api/pane${q}`, { "sec-fetch-site": "same-origin" }),
        ),
      );
      expect([real?.status, real?.body]).toEqual([404, none?.body]);
    }
    await other.open("zebra", zebra.candUrl);
    expect((await other.ask(at)).status).toBe(403);
    // Alpha's own member, alpha's cookie and path, on zebra's host: the storage there is another organization's.
    const own = [...(c.jars.get(new URL(at).hostname) ?? [])].map((x) => x.join("=")).join("; ");
    const zebraHost = new URL(await other.grant("zebra", zebra.candUrl)).host;
    expect((await c.ask(at, { host: zebraHost, cookie: own })).status).toBe(403);
    // With zebra's own cookie, carried to alpha's host under alpha's name.
    const [, value] = [
      ...([...other.jars].find(([h]) => h.endsWith(".localhost"))?.[1] ?? []),
    ][0] as [string, string];
    const key = new URL(at).hostname.split(".")[0];
    expect((await other.ask(at, { cookie: `parity_hub_pane_${key}=${value}` })).status).toBe(403);
    expect(seen).toEqual([]);
  });

  it("keeps the proxy's guards: listed hosts only, no way out by redirect, writes from the pane itself, no service worker", async () => {
    const alpha = await migration("alpha", A.id);
    await start({ migrations: [alpha] });
    await c.signIn();
    const at = await c.open("alpha", alpha.candUrl);
    const base = new URL(at).origin;
    const key = new URL(at).hostname.split(".")[0];
    for (const u of [
      studio.url,
      `${c.hub}/api/hub`,
      "http://169.254.169.254/",
      "file:///etc/passwd",
    ])
    {
      // A link out of the site: another host of its own, which then answers only for a listed site.
      const linked = await c.ask(`${base}/c/${key}/proxy?url=${encodeURIComponent(u)}`);
      const enter = linked.headers.location as string;
      expect(new URL(enter).origin, u).not.toBe(base);
      const entered = await c.ask(enter);
      const there = await c.ask(new URL(entered.headers.location as string, enter).href);
      expect([400, 403], u).toContain(there.status);
    }
    expect(seen).toEqual([]);
    // No site under a prefix on a host that one site has to itself.
    expect((await c.ask(`${base}/c/${key}/p/http/${new URL(alpha.candUrl).host}/`)).status).toBe(404);
    expect((await c.ask(`${base}/away`)).status).toBe(403);
    expect((await c.ask(`${base}/sw.js`)).status).toBe(200);
    expect((await c.ask(`${base}/sw.js`, { "service-worker": "script" })).status).toBe(404);
    seen = [];
    for (const [origin, status] of [
      [base, 200],
      [c.hub, 403],
      ["null", 403],
      ["", 403],
    ] as const)
      expect(
        (await c.ask(`${base}/cart`, origin ? { origin } : {}, "POST", "x")).status,
        origin,
      ).toBe(status);
    expect(seen).toHaveLength(1);
    // Every path is the site's, also the ones the hub uses elsewhere; the walk's report is not for it.
    seen = [];
    for (const p of ["/api/hub", "/p/x", "/proxy?url=x", "//two", "/a%2Fb?q=%20"])
      expect((await c.ask(base + p)).status, p).toBe(200);
    expect((await c.ask(`${base}/__parity/scrolled?ok=1`, {}, "POST")).status).toBe(204);
    expect(seen.map((s) => s.url)).toEqual([
      "/api/hub",
      "/p/x",
      "/proxy?url=x",
      "//two",
      "/a%2Fb?q=%20",
    ]);
    // An address of the site that looks like another host's stays on this one.
    expect(new URL(await c.open("alpha", `${alpha.candUrl}/evil.example/`)).origin).toBe(base);
  });

  it("with one fixed host the sites stay under their prefix, and a URL built at run time goes back under it", async () => {
    const alpha = await migration("alpha", A.id);
    const p = await freePort();
    await start({ migrations: [alpha], port: p, compareUrl: `http://localhost:${p}` });
    await c.signIn();
    const at = await c.open("alpha", alpha.candUrl);
    const under = `${new URL(at).pathname.replace(/\/proxy$/, "")}/p/http/${new URL(alpha.candUrl).host}`;
    const r = await c.ask(at);
    expect(r.body).toContain(`<base href="${under}/">`);
    expect(r.headers["set-cookie"]).toEqual([
      `sid=1; HttpOnly; Path=${under}/; Secure; SameSite=None; Partitioned`,
    ]);
    const own = new URL(at).origin;
    const back = await c.ask(`${own}/assets/x.js`, { referer: `${own}${under}/` });
    expect([back.status, back.headers.location]).toEqual([307, `${under}/assets/x.js`]);
  });

  it("another hub's migration opens the same way, and that hub is asked with its token only", async () => {
    const alpha = await migration("alpha", A.id);
    const far = await startHub({
      port: 0,
      token: "far-token-1234",
      uiDir: "",
      dir: alpha.dir,
      candUrl: alpha.candUrl,
      notifyFile: join(tmp.path, "far.json"),
    });
    try {
      await start({
        migrations: [{ id: "far", url: far.url, token: "far-token-1234", orgId: A.id }],
      });
      await c.signIn();
      const r = await c.ask(await c.open("far", alpha.candUrl));
      expect(r.status).toBe(200);
      expect(r.body).toContain("<title>alpha</title>");
      expect(r.body).toContain(`var H="${hub?.url}"`);
      expect(r.body).toMatch(/<base href="\/c\/[0-9a-f]{32}\/p\/http\//);
      expect(r.headers["content-security-policy"]).toBe(`frame-ancestors 'self' ${hub?.url}`);
      expect(JSON.stringify([seen, r])).not.toContain("far-token-1234");
    } finally {
      await far.close();
    }
  });

  it("gives a grant only to the hub's own page, and refuses a sibling subdomain's requests", async () => {
    const alpha = await migration("alpha", A.id);
    await start({ migrations: [alpha] });
    await c.signIn();
    const pane = `/m/alpha/api/pane?url=${encodeURIComponent(alpha.candUrl)}`;
    for (const from of ["same-site", "cross-site", undefined]) {
      const r = await c.ask(
        pane,
        from ? { "sec-fetch-site": from, "sec-fetch-dest": "document" } : {},
      );
      expect([r.status, r.headers.location], from).toEqual([403, undefined]);
    }
    for (const dest of ["image", "iframe", "empty"])
      expect(
        (await c.ask("/api/hub", { "sec-fetch-site": "same-site", "sec-fetch-dest": dest })).status,
        dest,
      ).toBe(403);
    // A link to the hub from anywhere still opens it.
    expect(
      (await c.ask("/", { "sec-fetch-site": "cross-site", "sec-fetch-dest": "document" })).status,
    ).toBe(200);
  });

  // ---- a real browser ----------------------------------------------------------------------------
  /** `loopback`: 127.0.0.1 and *.localhost. `siblings`: https on two names of one site, the shape of a deployed hub. */
  const browse = async (
    shape: "loopback" | "siblings",
    migrations: NonNullable<HubOptions["migrations"]>,
    org: string,
    wild: boolean,
    use: (page: Page, hubUrl: string) => Promise<void>,
  ) => {
    let front: Server | undefined;
    let browser: Browser | undefined;
    const inner = await freePort();
    let tls = 0;
    if (shape === "siblings") {
      const [key, cert] = [join(tmp.path, "key.pem"), join(tmp.path, "cert.pem")];
      execFileSync(
        "openssl",
        [
          "req",
          "-x509",
          "-newkey",
          "rsa:2048",
          "-nodes",
          "-days",
          "2",
          "-subj",
          "/CN=example.test",
          "-keyout",
          key,
          "-out",
          cert,
        ],
        { stdio: "ignore" },
      );
      front = createTls({ key: readFileSync(key), cert: readFileSync(cert) }, (req, res) => {
        const up = request(
          {
            host: "127.0.0.1",
            port: inner,
            path: req.url,
            method: req.method,
            headers: req.headers,
          },
          (r) => {
            res.writeHead(r.statusCode ?? 502, r.headers);
            r.pipe(res);
          },
        );
        up.on("error", () => res.destroy());
        req.pipe(up);
      });
      tls = await listen(front);
    }
    const sub = wild ? "*.compare" : "compare";
    await start(
      {
        migrations,
        port: inner,
        ...(front
          ? {
              publicUrl: `https://hub.example.test:${tls}`,
              compareUrl: `https://${sub}.example.test:${tls}`,
            }
          : { compareUrl: `http://${wild ? "*" : "compare"}.localhost:${inner}` }),
      },
      org,
    );
    const hubUrl = front ? `https://hub.example.test:${tls}` : `http://127.0.0.1:${inner}`;
    try {
      browser = await chromium.launch({
        args: ["--host-resolver-rules=MAP *.example.test 127.0.0.1"],
      });
      const p = await (await browser.newContext({ ignoreHTTPSErrors: true })).newPage();
      await p.goto(`${hubUrl}/auth/login`);
      expect(p.url()).toBe(`${hubUrl}/`);
      await use(p, hubUrl);
    } finally {
      await browser?.close();
      if (front) {
        front.closeAllConnections();
        await new Promise((r) => front?.close(r));
      }
    }
  };
  const frame = (p: Page, mig: string, url: string, q = "") =>
    p.evaluate(
      ([src]) => {
        const f = document.createElement("iframe");
        f.setAttribute("sandbox", "allow-same-origin allow-scripts allow-forms allow-popups");
        f.src = src as string;
        document.body.append(f);
      },
      [`/m/${mig}/api/pane?url=${encodeURIComponent(url)}${q}`],
    );
  const report = async (where: string) => {
    await vi.waitFor(() => expect(seen.some((s) => s.url === where)).toBe(true), {
      timeout: 15_000,
    });
    return JSON.parse(seen.find((s) => s.url === where)?.body ?? "") as Record<string, string>;
  };

  /** Runs in the compared page: tries the hub every way a script can, then says what it got, to its own site. */
  const hostile = (hubUrl: string, betaUrl: string) => `<script>(async function(){
    var H=${JSON.stringify(hubUrl)}, out={};
    async function t(k,f){try{var r=await f();out[k]=r.type+":"+r.status+":"+(await r.text())}catch(e){out[k]="blocked"}}
    await t("read",()=>fetch(H+"/m/alpha/api/hub",{credentials:"include"}));
    await t("opaque",()=>fetch(H+"/m/alpha/api/hub",{credentials:"include",mode:"no-cors"}));
    await t("write",()=>fetch(H+"/m/alpha/api/tool/TASK_ADD",{method:"POST",credentials:"include",mode:"no-cors",body:JSON.stringify({text:"owned"})}));
    await t("json",()=>fetch(H+"/m/alpha/api/tool/TASK_ADD",{method:"POST",credentials:"include",headers:{"content-type":"application/json"},body:JSON.stringify({text:"owned"})}));
    await t("logout",()=>fetch(H+"/auth/logout",{method:"POST",credentials:"include",mode:"no-cors"}));
    await t("here",()=>fetch(location.origin+"/api/hub"));
    try{out.dom=String(parent.document.title)}catch(e){out.dom="blocked"}
    out.image=await new Promise(r=>{var i=new Image();i.onload=()=>r("shown");i.onerror=()=>r("blocked");i.src=H+"/m/alpha/hub-shots/s-abc.png"});
    out.nested=await new Promise(r=>{var f=document.createElement("iframe");f.src=H+"/m/beta/api/pane?url="+encodeURIComponent(${JSON.stringify(betaUrl)});f.onload=()=>{try{r(f.contentDocument&&/beta/.test(f.contentDocument.title)?"read beta":"blocked")}catch(e){r("blocked")}};document.body.append(f)});
    try{await navigator.serviceWorker.register(new URL("sw.js",document.baseURI).href);out.sw="registered"}catch(e){out.sw="blocked"}
    out.cookie=document.cookie; out.href=location.href; out.ref=document.referrer;
    document.cookie="own=1; path=/; SameSite=Lax"; out.own=String(/own=1/.test(document.cookie));
    await fetch("/report",{method:"POST",body:JSON.stringify(out)});
  })()</script>`;

  for (const shape of ["loopback", "siblings"] as const) {
    it(`in Chromium, a compared page can neither read nor write the hub, and the cockpit reaches it by message (${shape})`, async () => {
      const [alpha, beta] = [await migration("alpha", A.id), await migration("beta", A.id)];
      mkdirSync(join(alpha.dir, "hub-shots"));
      const png = Buffer.from(
        "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
        "base64",
      );
      writeFileSync(join(alpha.dir, "hub-shots", "s-abc.png"), png);
      const inbox = join(alpha.dir, "inbox.jsonl");
      await browse(shape, [alpha, beta], A.id, false, async (p, hubUrl) => {
        page = `<div id="mark" style="margin-top:4000px;height:20px">x</div><div style="height:4000px"></div>${hostile(hubUrl, beta.candUrl)}`;
        await p.evaluate(() => {
          const w = window as unknown as { got: unknown[] };
          w.got = [];
          addEventListener("message", (e) => w.got.push([e.origin, e.data]));
        });
        await frame(p, "alpha", alpha.candUrl);
        const out = await report("/report");
        expect(out).toMatchObject({
          read: "blocked",
          opaque: "opaque:0:",
          write: "opaque:0:",
          json: "blocked",
          logout: "opaque:0:",
          dom: "blocked",
          image: "blocked",
          nested: "blocked",
          sw: "blocked",
          cookie: "",
          own: "true",
        });
        expect(out.here).not.toContain("phase");
        expect(out.ref).not.toContain("alpha");
        expect(out.href).not.toMatch(/grant|alpha/);
        expect(existsSync(inbox)).toBe(false);
        // The same calls from the app's own page work: what stopped them above was the origin.
        const own = await p.evaluate(async () => {
          const add = await fetch("/m/alpha/api/tool/TASK_ADD", {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ text: "mine" }),
          });
          const shot = new Image();
          shot.src = "/m/alpha/hub-shots/s-abc.png";
          await shot.decode();
          return [(await fetch("/m/alpha/api/hub")).status, add.status, shot.width];
        });
        expect(own).toEqual([200, 200, 1]);
        expect(readFileSync(inbox, "utf8")).toContain("mine");

        const { origin } = await p.evaluate(async () => (await fetch("/m/alpha/api/pane")).json());
        const say = (m: unknown) =>
          p.evaluate(
            ([m, o]) =>
              (document.querySelector("iframe") as HTMLIFrameElement).contentWindow?.postMessage(
                m,
                o as string,
              ),
            [m, origin] as const,
          );
        const inside = p.frames().find((f) => f.parentFrame() === p.mainFrame());
        await say({ parity: "focus", selector: "#mark" });
        await vi.waitFor(async () =>
          expect(await inside?.evaluate(() => scrollY)).toBeGreaterThan(3000),
        );
        await say({ parity: "scroll", top: 120, left: 0 });
        await vi.waitFor(async () => expect(await inside?.evaluate(() => scrollY)).toBe(120));
        await vi.waitFor(async () =>
          expect(
            await p.evaluate(() => (window as unknown as { got: unknown[] }).got),
          ).toContainEqual([origin, { parity: "scroll", top: 120, left: 0 }]),
        );
      });
    }, 60_000);
  }

  it("in Chromium, each compared site is at its own path and keeps its own cookies: first load, reload, links, mobile", async () => {
    const alpha = await migration("alpha", A.id);
    const prodUrl = await site("production");
    // Drawn by path after load, like a header that is transparent on the home only.
    page = `<h1></h1><a id="rel" href="/shop?c=1#top">shop</a><a id="abs" href="${alpha.candUrl}about">about</a><a id="other" href="${prodUrl}cart">production</a>
      <script>document.querySelector("h1").textContent=location.pathname==="/"?"home":"inner";
      document.cookie="who="+document.title+"; path=/";
      history.pushState(1,"",${JSON.stringify(alpha.candUrl)}.slice(0,-1)+location.pathname+"?spa=1");</script>`;
    await browse("loopback", [{ ...alpha, prodUrl }], A.id, true, async (p) => {
      const drawn = (f: Page | Frame) =>
        f.evaluate(() => [
          document.querySelector("h1")?.textContent,
          location.pathname + location.hash,
          document.baseURI === location.href,
          document.cookie,
        ]);
      const open = async (url: string, q = "") => {
        await frame(p, "alpha", url, q);
        const f = p.frames().at(-1) as Frame;
        await f.waitForSelector("#other");
        return f;
      };
      const cand = await open(alpha.candUrl);
      const prod = await open(prodUrl);
      // As when opened directly.
      const direct = await p.context().newPage();
      await direct.goto(alpha.candUrl);
      expect(await drawn(direct)).toEqual(["home", "/", true, "who=alpha"]);
      expect(await drawn(cand)).toEqual(["home", "/", true, "who=alpha"]);
      expect(await drawn(prod)).toEqual(["home", "/", true, "who=production"]);
      expect(new URL(cand.url()).host).not.toBe(new URL(prod.url()).host);
      // `pushState` with the site's own origin spelled out is kept, as a path here.
      expect(new URL(cand.url()).search).toBe("?spa=1");

      const go = async (f: Frame, act: () => Promise<unknown>) =>
        Promise.all([f.waitForNavigation({ waitUntil: "load" }), act()]);
      await go(cand, () => cand.evaluate(() => location.reload()));
      expect(await drawn(cand)).toEqual(["home", "/", true, "who=alpha"]);
      const host = new URL(cand.url()).host;
      await go(cand, () => cand.click("#rel"));
      expect(await drawn(cand)).toEqual(["inner", "/shop", true, "who=alpha"]);
      await go(cand, () => cand.click("#abs"));
      expect([await drawn(cand), new URL(cand.url()).host]).toEqual([
        ["inner", "/about", true, "who=alpha"],
        host,
      ]);
      // A link from the new site to production opens production, on production's host.
      await go(cand, () => cand.click("#other"));
      expect(await drawn(cand)).toEqual(["inner", "/cart", true, "who=production"]);
      expect(new URL(cand.url()).host).toBe(new URL(prod.url()).host);

      // The device holds across a reload and a link, and goes back.
      const phone = await open(alpha.candUrl, "&viewport=mobile");
      seen = [];
      await go(phone, () => phone.evaluate(() => location.reload()));
      await go(phone, () => phone.click("#rel"));
      await open(alpha.candUrl);
      const agents = seen.filter((s) => !s.url.includes("favicon"));
      expect(agents.map((s) => /iPhone/.test(String(s.headers["user-agent"])))).toEqual([
        true,
        true,
        false,
      ]);
    });
  }, 60_000);

  it("in Chromium, what one organization's site stored is not there for another's", async () => {
    const [alpha, zebra] = [await migration("alpha", A.id), await migration("zebra", B.id)];
    studio.orgs = [A, B];
    page = `<script>(async function(){var had=[localStorage.getItem("k"),document.cookie].join("|");
      localStorage.setItem("k","stored");document.cookie="wide=1; path=/; domain=.example.test";
      await fetch("/had",{method:"POST",body:JSON.stringify({had:had,now:[localStorage.getItem("k"),document.cookie].join("|")})})})()</script>`;
    await browse("siblings", [alpha, zebra], `${A.id},${B.id}`, true, async (p) => {
      await frame(p, "alpha", alpha.candUrl);
      expect(await report("/had")).toEqual({ had: "|", now: "stored|wide=1" });
      seen = [];
      await p.reload();
      await frame(p, "alpha", alpha.candUrl);
      expect((await report("/had")).had).toBe("stored|wide=1"); // it was kept, so its absence below means something
      seen = [];
      expect(
        await p.evaluate(
          async (org) =>
            (await fetch("/auth/org", { method: "POST", body: JSON.stringify({ org }) })).status,
          B.id,
        ),
      ).toBe(200);
      await frame(p, "zebra", zebra.candUrl);
      expect((await report("/had")).had).toBe("|");
    });
  }, 60_000);
});
