import { existsSync, mkdirSync, readFileSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { at, figKiwi, g, pi, rectBlob, solid, zip } from "../design/fixture.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

// DOCUMENT > CANVAS "Home" > FRAME "Hero" (red 40x20)
const fig = zip({
  "canvas.fig": figKiwi(
    [
      { guid: g(0), type: "DOCUMENT" },
      { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Home" },
      { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Hero", size: { x: 40, y: 20 }, transform: at(0, 0), fillPaints: [solid(1, 0, 0)] },
    ],
    [rectBlob(0, 0, 10, 10)],
  ),
});
const emptyFig = zip({ "canvas.fig": figKiwi([{ guid: g(0), type: "DOCUMENT" }]) });

describe("hub: design upload and the design panel", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let drafts: string;
  let h: Awaited<ReturnType<typeof startHub>>;
  const published: string[] = [];

  const start = async (extra: Record<string, unknown> = {}) => {
    h = await startHub({
      port: 0,
      token: TOKEN,
      adminToken: ADMIN,
      uiDir: "",
      dir,
      draftsDir: drafts,
      publishDesign: async (path, name) => {
        published.push(`${name}:${existsSync(path)}`);
        return { fileId: "abc123", images: 0, skippedImages: [] };
      },
      ...extra,
    });
  };
  const upload = (qs: string, body: Uint8Array | string, init: { admin?: string | null; type?: string } = {}) =>
    fetch(`${h.url}/api/intake/design${qs}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": init.type ?? "application/octet-stream",
        ...(init.admin === null ? {} : { "x-parity-admin": init.admin ?? ADMIN }),
      },
      body: typeof body === "string" ? body : Buffer.from(body),
    });
  const get = (p: string) => fetch(`${h.url}${p}`, { headers: { authorization: `Bearer ${TOKEN}` } });

  beforeEach(() => {
    tmp = makeTmpDir("hub-design-");
    dir = join(tmp.path, "m", ".parity");
    drafts = join(tmp.path, "drafts");
    mkdirSync(dir, { recursive: true });
    published.length = 0;
  });
  afterEach(async () => {
    await h?.close();
    tmp.cleanup();
  });

  it("streams a .fig to the drafts dir and returns what is in it", async () => {
    await start();
    const r = await upload("?name=My%20Design", fig);
    expect(r.status).toBe(200);
    const j = await r.json();
    expect(j.path).toMatch(new RegExp(`^${drafts.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/my-design-[0-9a-f]{12}\\.fig$`));
    expect(j.size).toBe(fig.length);
    expect(j.pages).toHaveLength(1); // a floor: the index is real, not empty
    expect(j.pages[0].frames[0]).toMatchObject({ name: "Hero", width: 40, height: 20 });
    expect(j.published).toBeNull();
    expect(readFileSync(j.path).equals(Buffer.from(fig))).toBe(true);
    expect(readdirSync(drafts).filter((f) => f.endsWith(".part"))).toEqual([]);
  });

  it("publishes only when asked", async () => {
    await start();
    const j = await (await upload("?name=d&publish=1", fig)).json();
    expect(j.published).toMatchObject({ fileId: "abc123" });
    expect(published).toEqual(["d.fig:true"]);
  });

  it("an upload that cannot publish still lands, and says why", async () => {
    await start({ publishDesign: async () => { throw new Error("no remote configured"); } });
    const j = await (await upload("?name=d&publish=1", fig)).json();
    expect(j.path).toMatch(/d-[0-9a-f]{12}\.fig$/);
    expect(j.published).toBeNull();
    expect(j.publishError).toBe("no remote configured");
  });

  it("needs the hub token, then the admin token, and uploading is off without one configured", async () => {
    await start();
    expect((await fetch(`${h.url}/api/intake/design?name=d`, { method: "POST", headers: { "x-parity-admin": ADMIN, "content-type": "application/octet-stream" }, body: Buffer.from(fig) })).status).toBe(401);
    expect((await upload("?name=d", fig, { admin: null })).status).toBe(403);
    expect((await upload("?name=d", fig, { admin: "wrong" })).status).toBe(403);
    expect(existsSync(drafts) ? readdirSync(drafts) : []).toEqual([]);
    await h.close();
    await start({ adminToken: undefined });
    expect((await upload("?name=d", fig)).status).toBe(403);
    expect((await (await get("/api/intake/capabilities")).json()).design.upload).toBe(false);
  });

  it("refuses what is not a .fig before keeping it", async () => {
    await start();
    expect((await upload("?name=d", "<html>nope</html> padding padding")).status).toBe(415);
    expect((await upload("?name=d", fig, { type: "application/json" })).status).toBe(415);
    expect((await upload("", fig)).status).toBe(400); // no name
    // a real zip with no canvas, and a file with no frames: both rejected after indexing, nothing left behind
    expect((await upload("?name=d", zip({ "meta.json": new TextEncoder().encode("{}") }))).status).toBe(422);
    expect((await upload("?name=d", emptyFig)).status).toBe(422);
    expect(existsSync(drafts) ? readdirSync(drafts) : []).toEqual([]);
  });

  it("a corrupt re-upload over a good file is refused and leaves the good file in place", async () => {
    await start();
    const good = (await (await upload("?name=d", fig)).json()).path as string;
    for (const bad of [emptyFig, zip({ "meta.json": new TextEncoder().encode("{}") })]) {
      expect((await upload("?name=d", bad)).status).toBe(422);
      expect(readFileSync(good).equals(Buffer.from(fig))).toBe(true);
    }
    expect(readdirSync(drafts).map((f) => join(drafts, f))).toEqual([good]); // no part left behind
  });

  it("each upload keeps its own file: a later upload under the same name never replaces the path a client holds", async () => {
    await start();
    // A starts and stalls mid-body; B, same name, lands first. Each answer's path holds that
    // upload's bytes, so the wizard launches with the file its user sent, whatever came after.
    let release = () => {};
    const held = new Promise<void>((r) => (release = r));
    const body = new ReadableStream({
      async start(c) {
        c.enqueue(fig.subarray(0, 16));
        await held;
        c.enqueue(fig.subarray(16));
        c.close();
      },
    });
    const a = fetch(`${h.url}/api/intake/design?name=d`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-parity-admin": ADMIN, "content-type": "application/octet-stream" }, body, duplex: "half" } as RequestInit);
    await new Promise((r) => setTimeout(r, 100)); // A's handler is running
    const other = zip({ "canvas.fig": figKiwi([{ guid: g(0), type: "DOCUMENT" }, { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "B" }, { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "B", size: { x: 10, y: 10 }, transform: at(0, 0) }]) });
    const b = await upload("?name=d", other);
    expect(b.status).toBe(200);
    const bPath = (await b.json()).path as string;
    release();
    const ar = await a;
    expect(ar.status).toBe(200);
    const aPath = (await ar.json()).path as string;
    expect(aPath).not.toBe(bPath);
    expect(readFileSync(aPath).equals(Buffer.from(fig))).toBe(true);
    expect(readFileSync(bPath).equals(Buffer.from(other))).toBe(true);
    // The same bytes again are the same file, not a third copy.
    expect((await (await upload("?name=d", fig)).json()).path).toBe(aPath);
    expect(readdirSync(drafts)).toHaveLength(2);
  });

  it("sweeps stale parts a crashed upload left behind, and keeps a fresh one", async () => {
    mkdirSync(drafts, { recursive: true });
    const stale = join(drafts, "d.fig.dead.part");
    const fresh = join(drafts, "d.fig.live.part");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "x");
    const old = new Date(Date.now() - 2 * 60 * 60_000);
    utimesSync(stale, old, old);
    await start();
    expect(existsSync(stale)).toBe(false);
    expect(existsSync(fresh)).toBe(true);
  });

  it("enforces the size cap, declared or not, and keeps no partial file", async () => {
    await start({ maxDesignBytes: 64 });
    expect((await upload("?name=big", fig)).status).toBe(413);
    expect(existsSync(drafts) ? readdirSync(drafts) : []).toEqual([]);
  });

  it("counts what actually arrives, not what the client declares", async () => {
    await start({ maxDesignBytes: 64 });
    const body = new ReadableStream({ start: (c) => { c.enqueue(fig.subarray(0, 40)); c.enqueue(fig.subarray(40)); c.close(); } });
    const r = await fetch(`${h.url}/api/intake/design?name=big`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "x-parity-admin": ADMIN, "content-type": "application/octet-stream" }, body, duplex: "half" } as RequestInit);
    expect(r.status).toBe(413); // chunked: there is no content-length to trust
    expect(existsSync(drafts) ? readdirSync(drafts) : []).toEqual([]);
  });

  it("renders a frame through the migration's design, caches it, and refuses unsafe nodes", async () => {
    mkdirSync(join(dir, "design"), { recursive: true });
    writeFileSync(join(dir, "design", "source.fig"), fig);
    await start();
    const pages = await (await get("/api/design/pages")).json();
    expect(pages).toMatchObject({ kind: "local" });
    const id = pages.pages[0].frames[0].id;

    const r = await get(`/api/design/frame?node=${encodeURIComponent(id)}&scale=2`);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("image/png");
    const png = Buffer.from(await r.arrayBuffer());
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.readUInt32BE(16)).toBe(80); // 40px at 2x: the scale is honoured
    const cached = readdirSync(join(dir, "design", "renders"));
    expect(cached).toHaveLength(1);
    expect(cached[0]).toMatch(/^0_2@2-drawn-\d+\.png$/);
    expect(Buffer.from(await (await get(`/api/design/frame?node=${id}&scale=2`)).arrayBuffer()).equals(png)).toBe(true);
    expect(readdirSync(join(dir, "design", "renders"))).toHaveLength(1); // served from the cache

    for (const bad of ["../../etc/passwd", "a/b", "", "1:2%00"]) {
      expect((await get(`/api/design/frame?node=${encodeURIComponent(bad)}`)).status, bad).toBe(400);
    }
    expect((await get("/api/design/frame?node=9:99")).status).toBe(404);
  });

  it("clamps a display render to 4096 px on the longest side and says the scale used", async () => {
    mkdirSync(join(dir, "design"), { recursive: true });
    writeFileSync(
      join(dir, "design", "source.fig"),
      zip({
        "canvas.fig": figKiwi([
          { guid: g(0), type: "DOCUMENT" },
          { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Home" },
          { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Long page", size: { x: 100, y: 3000 }, transform: at(0, 0), fillPaints: [solid(1, 1, 1)] },
        ]),
      }),
    );
    await start();
    const r = await get("/api/design/frame?node=0:2&scale=2"); // 6000 px asked
    expect(r.status).toBe(200);
    const scale = Number(r.headers.get("x-parity-scale"));
    expect(scale).toBeLessThan(2);
    const png = Buffer.from(await r.arrayBuffer());
    expect(png.readUInt32BE(20)).toBeLessThanOrEqual(4096); // height
    expect(png.readUInt32BE(20)).toBe(Math.round(3000 * scale));
    // DESIGN_RENDER: 8000 px on the longest side, the scale used in its caption.
    const res = await (await fetch(`${h.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "DESIGN_RENDER", arguments: { id: "0:2", scale: 4 } } }) })).json();
    expect(JSON.stringify(res.result.content)).toContain("at 2.666x");
  });

  it("a migration without a design says so, not an empty list", async () => {
    await start();
    expect((await get("/api/design/pages")).status).toBe(404);
    expect((await get("/api/design/frame?node=1:2")).status).toBe(404);
  });

  it("serves the DESIGN_* tools over /mcp, with the render as image content", async () => {
    mkdirSync(join(dir, "design"), { recursive: true });
    writeFileSync(join(dir, "design", "source.fig"), fig);
    await start();
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await (await fetch(`${h.url}/mcp`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }) })).json()).result;
    const pages = JSON.parse((await call("DESIGN_PAGES")).content[0].text);
    const id = pages[0].frames[0].id;
    const img = await call("DESIGN_RENDER", { id });
    expect(img.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
    expect(Buffer.from(img.content[0].data, "base64").subarray(1, 4).toString()).toBe("PNG");
    expect((await call("DESIGN_RENDER", { id: "../x" })).isError).toBe(true);
  });
});
