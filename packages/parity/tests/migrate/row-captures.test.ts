import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { declaredPlan } from "../../src/migrate/declared-plan.ts";
import { declaredView } from "../../src/migrate/declared-read.ts";
import { type MigrationPlan, withDeclared } from "../../src/migrate/plan.ts";
import { recordRowCaptures } from "../../src/migrate/row-captures.ts";
import type { LoadedRecording } from "../../src/storage/capture-store.ts";
import type { MigrationBundle } from "../../src/types/migrate.ts";
import { acmeHome } from "../helpers/io-page.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("row-captures-");
});
afterEach(() => tmp.cleanup());

const html = acmeHome();
const keys = declaredView("mobile", html)?.sections ?? [];

/** The home recorded at two widths: each section a 50px band, one after the other, on a frame as tall as the page. */
function recording(): LoadedRecording {
  const pages = (["mobile", "desktop"] as const).map((vp) => {
    const width = vp === "mobile" ? 400 : 1440;
    const height = keys.length * 60;
    const frame = join(tmp.path, `home-${vp}.png`);
    writeFileSync(frame, PNG.sync.write(new PNG({ width, height })));
    const nodes = [
      { key: "body", rect: { x: 0, y: 0, width, height } },
      ...keys.flatMap((s, i) =>
        // The section with no wrapper has no element; on the phone the FAQ is not drawn.
        s.elements[0] && !(vp === "mobile" && s.id.includes("faq"))
          ? [{ key: s.elements[0], rect: { x: 0, y: i * 60, width, height: 50 } }]
          : [],
      ),
    ];
    return {
      cap: {
        url: "https://www.example.com/",
        viewport: vp,
        pass: "visual",
        status: 200,
        screenshotPath: frame,
        html,
      },
      probe: [
        frame,
        {
          side: { screenshot: frame, devicePixelRatio: 1 },
          boxTree: { found: true, nodes, truncated: false },
        },
      ],
    };
  });
  return {
    ctx: {
      viewports: ["mobile", "desktop"],
      prodPages: pages.map((p) => p.cap),
      visualProbes: new Map(pages.map((p) => p.probe as [string, unknown])),
    },
  } as unknown as LoadedRecording;
}

function plan(rec: LoadedRecording): MigrationPlan {
  const views = (["mobile", "desktop"] as const).map((vp) => {
    const at = rec.ctx.prodPages.find((p) => p.viewport === vp);
    const probe = rec.ctx.visualProbes?.get(at?.screenshotPath ?? "");
    return declaredView(vp, html, probe?.boxTree?.found ? probe.boxTree : null) as NonNullable<
      ReturnType<typeof declaredView>
    >;
  });
  return withDeclared(
    {
      url: "https://www.example.com",
      timestamp: "2027-01-01T00:00:00.000Z",
      source: { kind: "live-only", label: "live", dir: null, notes: [] },
      target: { name: null },
      pages: [{ path: "/", kind: "home", status: "pending" }],
      components: [],
    },
    declaredPlan([{ path: "/", kind: "home", views }]),
  );
}

const manifest = (): MigrationBundle =>
  JSON.parse(readFileSync(join(tmp.path, "migrate", "www.example.com", "manifest.json"), "utf8"));

describe("recordRowCaptures", () => {
  it("gives each declared row its capture at both widths, cut from the recording", () => {
    const rec = recording();
    const p = plan(rec);
    const out = recordRowCaptures(tmp.path, p, rec);
    if ("unavailable" in out) throw new Error(out.unavailable);
    const located = p.components.filter((c) => c.selector);
    expect(located.length).toBeGreaterThan(5);
    expect(out.written).toHaveLength(located.length);
    const hero = manifest().components.find((c) => c.role === "hero");
    expect(hero?.selector).toBe(".vtex-render__container-id-hero");
    expect(hero?.html).toContain('<img src="/flex-layout.row#hero.jpg"');
    expect(PNG.sync.read(readFileSync(hero?.screenshotPath as string)).width).toBe(400);
    const desktop = hero?.viewportVariants?.find((v) => v.viewport === "desktop");
    expect(desktop?.html).toContain("vtex-render__container-id-hero");
    const shot = PNG.sync.read(readFileSync(desktop?.screenshotPath as string));
    expect([shot.width, shot.height]).toEqual([1440, 50]);
  });

  it("says which viewport it could not place, and draws nothing there", () => {
    const rec = recording();
    const out = recordRowCaptures(tmp.path, plan(rec), rec);
    if ("unavailable" in out) throw new Error(out.unavailable);
    expect(out.skipped).toContainEqual({
      row: "home-faq",
      viewport: "mobile",
      why: "the recording has no box or no frame of it",
    });
    const faq = manifest().components.find((c) => c.role === "home-faq");
    expect(faq?.screenshotPath).toBe("");
    expect(
      existsSync(
        join(
          tmp.path,
          "migrate",
          "www.example.com",
          "components",
          "home-faq-declared",
          "desktop",
          "screenshot.png",
        ),
      ),
    ).toBe(true);
  });

  it("adds the missing viewport to a capture already there, and keeps the rest of it", () => {
    const rec = recording();
    const run = join(tmp.path, "migrate", "www.example.com");
    mkdirSync(run, { recursive: true });
    writeFileSync(
      join(run, "manifest.json"),
      JSON.stringify({
        url: "https://www.example.com",
        timestamp: "2027-01-01T00:00:00.000Z",
        components: [
          {
            role: "hero",
            selector: ".vtex-render__container-id-hero",
            html: "<div>live</div>",
            screenshotPath: "/live.png",
            tailwind: ["flex"],
          },
        ],
      }),
    );
    recordRowCaptures(tmp.path, plan(rec), rec);
    const heroes = manifest().components.filter(
      (c) => c.selector === ".vtex-render__container-id-hero",
    );
    expect(heroes).toHaveLength(1);
    expect(heroes[0]).toMatchObject({
      html: "<div>live</div>",
      screenshotPath: "/live.png",
      tailwind: ["flex"],
    });
    expect(heroes[0]?.viewportVariants?.map((v) => v.viewport)).toEqual(["desktop"]);
  });
});
