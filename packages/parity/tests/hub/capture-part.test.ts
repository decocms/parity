import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { shipBrief } from "../../src/hub/container-brief.ts";
import { captureOf } from "../../src/hub/self-check.ts";
import type { PlanComponent } from "../../src/migrate/plan.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
let run: string;
beforeEach(() => {
  tmp = makeTmpDir("capture-part-");
  dir = join(tmp.path, ".parity");
  run = join(dir, "migrate", "www.example.com");
});
afterEach(() => tmp.cleanup());

const put = (rel: string, bytes = 1000) => {
  mkdirSync(dirname(join(run, rel)), { recursive: true });
  writeFileSync(join(run, rel), Buffer.alloc(bytes, rel.length));
};

/** A capture of three components, each with its picture and its images, as `parity capture` leaves it. */
function capture(images: Record<string, string[]>) {
  const components = Object.entries(images).map(([role, imgs]) => {
    put(`components/${role}.png`);
    for (const i of imgs) put(i, 50_000);
    return {
      ...{ role, selector: `.${role}`, html: `<section class="${role}"></section>` },
      screenshotPath: `components/${role}.png`,
      imageFiles: imgs.map((path) => ({ url: `https://www.example.com/${path}`, path })),
      ...{ tailwind: [], interactions: [], scope: "page" },
    };
  });
  writeFileSync(
    join(run, "manifest.json"),
    JSON.stringify({
      ...{ url: "https://www.example.com", timestamp: "2027-01-01T00:00:00.000Z" },
      ...{ viewport: "mobile", viewports: ["mobile", "desktop"], components, pages: [] },
    }),
  );
}
const row = (name: string) => ({ name, selector: `.${name}` }) as PlanComponent;
const filesUnder = (d: string): string[] =>
  readdirSync(d, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(d, join(e.parentPath, e.name)))
    .sort();

describe("a port's brief names its component's part of the capture, not the capture", () => {
  it("holds the files its entry names and the manifest's few fields, and says it is a part", () => {
    capture({
      hero: ["images/hero-1.jpg", "images/hero-2.jpg"],
      footer: ["images/footer.jpg"],
      shelf: ["images/shelf.jpg"],
    });
    const file = captureOf(dir, row("hero"))?.file as string;
    const entry = JSON.parse(readFileSync(file, "utf8"));
    const part = entry.paths_are_under as string;
    expect(dirname(part)).toBe(join(dir, "briefs"));
    expect(filesUnder(part)).toEqual([
      "components/hero.png",
      "images/hero-1.jpg",
      "images/hero-2.jpg",
      "manifest.json",
    ]);
    // Each path of the entry reads the same bytes under the part as under the capture.
    for (const rel of [
      entry.screenshotPath,
      ...entry.imageFiles.map((i: { path: string }) => i.path),
    ])
      expect(readFileSync(join(part, rel))).toEqual(readFileSync(join(run, rel)));
    const m = JSON.parse(readFileSync(join(part, "manifest.json"), "utf8"));
    expect(m).toMatchObject({ viewport: "mobile", viewports: ["mobile", "desktop"] });
    expect(m.part).toMatch(
      /^one component's files of the capture taken 2027-01-01T00:00:00.000Z \(3\), not the capture/,
    );
    // Nothing that reads a capture's components finds an empty list here: there is no list.
    expect(m.components).toBeUndefined();
    expect(m.pages).toBeUndefined();
  });

  it("a task for a joined computer carries that part, never the other components' files", () => {
    capture({
      hero: ["images/hero-1.jpg"],
      footer: ["images/footer-1.jpg", "images/footer-2.jpg"],
      shelf: ["images/shelf-1.jpg", "images/shelf-2.jpg"],
    });
    const file = captureOf(dir, row("hero"))?.file as string;
    const ship = shipBrief(`capture: ${file}`, "porter", dir, Number.POSITIVE_INFINITY);
    if ("refused" in ship) throw new Error(ship.refused);
    const sent = Object.keys(ship.files).sort();
    expect(sent).toHaveLength(4);
    expect(sent.filter((f) => /footer|shelf/.test(f))).toEqual([]);
    expect(sent.filter((f) => f.startsWith(".parity/migrate/"))).toEqual([]);
    expect(sent.filter((f) => f.endsWith("hero-1.jpg"))).toHaveLength(1);
  });

  it("is made anew for each brief: what a newer capture dropped is not there", () => {
    capture({ hero: ["images/hero-1.jpg", "images/hero-old.jpg"] });
    const first = JSON.parse(readFileSync(captureOf(dir, row("hero"))?.file as string, "utf8"));
    expect(filesUnder(first.paths_are_under)).toHaveLength(4);
    capture({ hero: ["images/hero-1.jpg"] });
    const again = JSON.parse(readFileSync(captureOf(dir, row("hero"))?.file as string, "utf8"));
    expect(again.paths_are_under).toBe(first.paths_are_under);
    expect(filesUnder(again.paths_are_under)).toEqual([
      "components/hero.png",
      "images/hero-1.jpg",
      "manifest.json",
    ]);
    expect(readdirSync(join(dir, "briefs")).filter((n) => n.endsWith(".tmp"))).toEqual([]);
  });

  it("a path that climbs out of the capture, or names nothing on disk, is not linked", () => {
    capture({ hero: ["images/hero-1.jpg"] });
    const m = JSON.parse(readFileSync(join(run, "manifest.json"), "utf8"));
    writeFileSync(join(dir, "secret.txt"), "x");
    m.components[0].imageFiles.push(
      { url: "a", path: "../../secret.txt" },
      { url: "b", path: "images/gone.jpg" },
    );
    writeFileSync(join(run, "manifest.json"), JSON.stringify(m));
    const part = JSON.parse(
      readFileSync(captureOf(dir, row("hero"))?.file as string, "utf8"),
    ).paths_are_under;
    expect(filesUnder(part)).toHaveLength(3);
    expect(existsSync(join(part, "images", "gone.jpg"))).toBe(false);
    expect(filesUnder(part).some((f) => f.includes("secret"))).toBe(false);
  });
});
