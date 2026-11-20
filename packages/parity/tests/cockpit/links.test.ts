import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(__dirname, "../../../cockpit/src");
const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
const all = files(SRC);

describe("cockpit links and chrome", () => {
  it("scans something", () => expect(all.length).toBeGreaterThan(20));
  it("no in-app link to the bare root: `/` redirects to the running migration, the grid is `/?todas`", () => {
    const bad = all.filter((f) => /\.tsx$/.test(f) && /href=("\/"|\{"\/"\})/.test(readFileSync(f, "utf8")));
    expect(bad).toEqual([]);
  });
  it("the phone's header-link sizing does not reach into the 'Ver site' menu", () => {
    const css = readFileSync(join(SRC, "styles.css"), "utf8");
    const flex = css.split("\n").find((l) => l.includes("display: inline-flex")) ?? "";
    expect(flex).not.toMatch(/header a\s*\{/);
    expect(css).toContain("header a:not(.site-menu a)");
  });
});
