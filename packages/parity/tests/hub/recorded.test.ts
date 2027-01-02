import { existsSync, mkdirSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import jpeg from "jpeg-js";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  recordedPage,
  recordedSectionShot,
  recordedShot,
  recordedView,
  recordingAgainShots,
} from "../../src/hub/recorded.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const T0 = Date.parse("2027-01-01T02:00:00Z") / 1000;
let t: ReturnType<typeof makeTmpDir>;
let dir: string;
beforeEach(() => {
  t = makeTmpDir("recorded-");
  dir = join(t.path, ".parity");
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({ golden: { recordedAt: "2027-01-01T03:00:00.000Z" } }),
  );
  writeFileSync(
    join(dir, "migration-plan.json"),
    JSON.stringify({
      url: "https://www.example.com",
      timestamp: "2027-01-01T00:00:00.000Z",
      pages: [
        { path: "/", kind: "home", components: ["hero", "shelf"] },
        { path: "/c", kind: "plp", components: ["shelf"] },
        { path: "/p/1/p", kind: "pdp", components: [] },
        { path: "/old", kind: "other", status: "skipped", components: [] },
        { path: "/b", kind: "other" },
      ],
      components: [
        { name: "footer", role: "footer", scope: "global", status: "pending" },
        { name: "hero", role: "hero", scope: "page", status: "pending" },
        { name: "header", role: "header", scope: "global", status: "pending" },
        {
          name: "shelf",
          role: "product-shelf",
          scope: "page",
          status: "pending",
          selector: "#shelf",
        },
      ],
    }),
  );
});
afterEach(() => t.cleanup());

const png = (w: number, h: number) => {
  const p = new PNG({ width: w, height: h });
  p.data.fill(200);
  return PNG.sync.write(p);
};
const recording = () =>
  join(
    dir,
    "migrate",
    "golden.recording",
    "output",
    "runs",
    "2027-01-01T02-00-00-000Z",
    "screenshots",
  );
function put(folder: string, name: string, at: number, bytes: Buffer = png(400, 1200)) {
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, name), bytes);
  utimesSync(join(folder, name), T0 + at, T0 + at);
}
const size = (b: Buffer | null) =>
  b ? (({ width, height }) => [width, height])(jpeg.decode(b)) : null;

describe("the recording's pages, while it is recorded", () => {
  it("lists the production pictures by the plan's pages, in the order they arrived, and the rest as waiting", async () => {
    put(recording(), "visual-_-desktop-prod.png", 20);
    put(recording(), "visual-_-mobile-prod.png", 25);
    put(recording(), "visual-_c-desktop-prod.png", 10);
    // None of these is a page recorded: the other side, another pass, a page the plan lacks, a file not written yet.
    put(recording(), "visual-_c-desktop-cand.png", 5);
    put(recording(), "extra-_b-mobile-prod.png", 5);
    put(recording(), "visual-_elsewhere-desktop-prod.png", 5);
    put(recording(), "visual-_b-mobile-prod.png", 5, Buffer.alloc(0));
    const v = await recordedView(dir);
    expect(v.pages.length).toBe(2);
    expect(v).toMatchObject({ state: "recording", recordedAt: null, total: 4 });
    expect(v.pages.map((p) => [p.path, p.viewports])).toEqual([
      ["/c", ["desktop"]],
      ["/", ["desktop", "mobile"]],
    ]);
    expect(v.waiting.map((p) => p.path)).toEqual(["/p/1/p", "/b"]);
  });

  it("says a recording that has written nothing yet, and one that never began, as what they are", async () => {
    mkdirSync(join(dir, "migrate", "golden.recording"), { recursive: true });
    expect(await recordedView(dir)).toMatchObject({ state: "recording", pages: [], total: 4 });
    rmSync(join(dir, "migrate"), { recursive: true });
    const none = await recordedView(dir);
    expect(none).toMatchObject({ state: "none", pages: [], total: 4 });
    expect(none.waiting.length).toBe(4);
  });

  it("counts a second recording's pictures beside the one in use, and says none is being made as null", async () => {
    expect(await recordingAgainShots(dir)).toBeNull();
    const again = recording().replace("golden.recording", "golden.again");
    mkdirSync(join(dir, "migrate", "golden.again"), { recursive: true });
    expect(await recordingAgainShots(dir)).toEqual({ done: 0, total: 8 });
    put(again, "visual-_-desktop-prod.png", 1);
    put(again, "visual-_-mobile-prod.png", 2);
    put(again, "visual-_c-desktop-cand.png", 3);
    expect(await recordingAgainShots(dir)).toEqual({ done: 2, total: 8 });
  });

  it("reads the installed recording once it ends, by the names it keeps there", async () => {
    mkdirSync(join(dir, "golden"), { recursive: true });
    writeFileSync(join(dir, "golden", "context.json"), "{}");
    put(join(dir, "golden", "files"), "0001-visual-_-desktop-prod.png", 1);
    put(join(dir, "golden", "files"), "0002-visual-_p_1_p-mobile-prod.png", 2);
    put(join(dir, "golden", "files"), "0003-visual-_-desktop-cand.png", 3);
    const v = await recordedView(dir);
    expect(v.pages.length).toBe(2);
    expect(v).toMatchObject({ state: "installed", recordedAt: "2027-01-01T03:00:00.000Z" });
    expect(v.pages.map((p) => p.path)).toEqual(["/", "/p/1/p"]);
  });
});

describe("one page opened", () => {
  beforeEach(() => {
    put(recording(), "visual-_-desktop-prod.png", 1, png(1440, 6000));
    const cap = join(dir, "migrate", "www.example.com");
    mkdirSync(join(cap, "shots"), { recursive: true });
    writeFileSync(join(cap, "shots", "shelf.png"), png(390, 500));
    writeFileSync(
      join(cap, "manifest.json"),
      JSON.stringify({
        components: [
          {
            role: "vitrine",
            selector: "#shelf",
            screenshotPath: "shots/shelf.png",
            html: "<div/>",
          },
          // A path that leaves the capture is no picture of it.
          { role: "header", selector: "header", screenshotPath: "../../migration.json", html: "" },
        ],
      }),
    );
  });

  it("gives its sections, a header first and a footer last, with where else each is used", async () => {
    const p = await recordedPage(dir, "/");
    expect(p?.sections.length).toBe(4);
    expect(p?.sections.map((s) => [s.name, s.pages, s.shot])).toEqual([
      ["header", 5, false],
      ["hero", 1, false],
      ["shelf", 2, true],
      ["footer", 5, false],
    ]);
    // 1440 x 6000 at 720 wide: 3000 rows, in bands of 1200.
    expect(p?.viewports).toEqual({ desktop: { bands: 3, width: 720, height: 3000 } });
    expect(p?.known).toBe(true);
    expect((await recordedPage(dir, "/b"))?.known).toBe(false);
    expect(await recordedPage(dir, "/nowhere")).toBeNull();
  });

  it("serves small pictures, looked up by name, never a path from the request", async () => {
    expect(size(await recordedShot(dir, "/", "desktop", "thumb"))).toEqual([320, 200]);
    expect(size(await recordedShot(dir, "/", "desktop", "2"))).toEqual([720, 600]);
    expect(size(await recordedSectionShot(dir, "shelf"))).toEqual([390, 500]);
    for (const [path, vp, part] of [
      ["/", "desktop", "3"],
      ["/", "desktop", "-1"],
      ["/", "desktop", "../x"],
      ["/", "tablet", "thumb"],
      ["/", "mobile", "thumb"],
      ["/../../migration.json", "desktop", "thumb"],
      ["/c", "desktop", "thumb"],
    ] as const)
      expect(await recordedShot(dir, path, vp, part), `${path} ${vp} ${part}`).toBeNull();
    for (const name of ["header", "hero", "../migration.json"])
      expect(await recordedSectionShot(dir, name), name).toBeNull();
  });

  it("makes each picture once, and keeps only the recording in use's", async () => {
    const first = await recordedShot(dir, "/", "desktop", "thumb");
    const kept = join(dir, "migrate", "recorded-view");
    const folders = readdirSync(kept);
    expect(folders.length).toBe(1);
    expect(await recordedShot(dir, "/", "desktop", "thumb")).toEqual(first);
    // Installed: the recording's folder is gone, its pictures are made again from the installed one.
    rmSync(join(dir, "migrate", "golden.recording"), { recursive: true });
    mkdirSync(join(dir, "golden"), { recursive: true });
    writeFileSync(join(dir, "golden", "context.json"), "{}");
    put(join(dir, "golden", "files"), "0001-visual-_-desktop-prod.png", 1, png(1440, 6000));
    expect(size(await recordedShot(dir, "/", "desktop", "thumb"))).toEqual([320, 200]);
    const now = readdirSync(kept).filter((f) => f.startsWith("page-"));
    expect(now.length).toBe(1);
    expect(folders).not.toContain(now[0]);
  });

  it("is behind the migration's access, like every migration route", async () => {
    const h = await startHub({
      port: 0,
      token: "hub-token",
      uiDir: "",
      migrations: [{ id: "acme", dir }],
    });
    try {
      const at = (p: string, auth = true) =>
        fetch(
          `${h.url}/m/acme${p}`,
          auth ? { headers: { authorization: "Bearer hub-token" } } : {},
        );
      expect((await at("/api/recorded", false)).status).toBe(401);
      expect((await at("/api/recorded/shot?path=%2F&vp=desktop&part=thumb", false)).status).toBe(
        401,
      );
      const v = await (await at("/api/recorded")).json();
      expect(v.pages.map((p: { path: string }) => p.path)).toEqual(["/"]);
      const shot = await at("/api/recorded/shot?path=%2F&vp=desktop&part=thumb");
      expect([shot.status, shot.headers.get("content-type")]).toEqual([200, "image/jpeg"]);
      expect((await at("/api/recorded/shot?path=%2Fc&vp=desktop&part=thumb")).status).toBe(404);
      expect((await at("/api/recorded/page?path=%2Fnowhere")).status).toBe(404);
      expect(existsSync(join(dir, "migrate", "recorded-view"))).toBe(true);
    } finally {
      await h.close();
    }
  });

  it("says what the store has against itself: each finding once, and never for a recording not measured", async () => {
    rmSync(join(dir, "migrate"), { recursive: true, force: true });
    const golden = join(dir, "golden");
    mkdirSync(golden, { recursive: true });
    writeFileSync(join(golden, "context.json"), "{}");
    expect((await recordedView(dir)).noise).toBeUndefined();

    const on = (page: string, viewport: string, state: string, regions = 0) => ({
      ...{ key: `${page}::${viewport}`, page, viewport, state },
      regions: Array.from({ length: regions }, () => ({ x: 0, y: 0, width: 1, height: 1 })),
    });
    const error = (page: string) => ({
      ...{ check: "console-errors-baseline", id: "console:abc", page, severity: "low", kind: "both" },
      ...{ summary: `in 2 pages (${page})`, details: "TypeError: x is undefined\n\nObserved on: …" },
    });
    const file = {
      ...{ version: 1, recordedAt: "r", measuredAt: "m", seen: "", kept: "", maxShare: 0.33 },
      pages: [
        on("/", "mobile", "varies", 2),
        on("/", "desktop", "steady"),
        on("/c", "mobile", "unsteady", 1),
        on("/c", "desktop", "unchecked"),
      ],
    };
    const write = (v: object) => writeFileSync(join(golden, "prod-varies.json"), JSON.stringify(v));
    write(file);
    const before = (await recordedView(dir)).noise;
    expect(before).toMatchObject({ compared: 3, steady: 1, unchecked: [{ page: "/c" }] });
    expect(before?.moves.map((m) => [m.page, m.regions, m.unsteady])).toEqual([
      ["/", 2, false],
      ["/c", 1, true],
    ]);
    // Not read is not "none found".
    expect(before).not.toHaveProperty("findings");

    write({ ...file, findings: [error("/"), error("/c")] });
    expect((await recordedView(dir)).noise?.findings).toEqual([
      { what: "TypeError: x is undefined", pages: ["/", "/c"] },
    ]);
  });
});
