import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { footerLinksHealth } from "../../src/checks/footer-links-health.ts";
import { navLinksHealth } from "../../src/checks/nav-links-health.ts";
import { readEvents } from "../../src/hub/data.ts";
import { addMissingPages } from "../../src/hub/missing-pages.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://www.example.com";
const CAND = "https://cand.example.net";
let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const plan = () => JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
const paths = () => plan().pages.map((p: { path: string }) => p.path);
const HOME = {
  ...{ path: "/", kind: "home", status: "done", boardItemId: "item-1" },
  closed: { score: 97 },
};
beforeEach(() => {
  tmp = makeTmpDir("missing-pages-");
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    url: PROD,
    components: [{ name: "Hero", status: "as-is", reference: { note: "the owner's" } }],
    pages: [
      HOME,
      { path: "/left-out", kind: "other", status: "skipped" },
      { path: "/shirt/p", kind: "pdp", status: "code" },
    ],
  });
});
afterEach(() => tmp.cleanup());

/** What the real link checks say of a home whose header and footer lead to these, by the candidate's answer. */
async function measured(id: string, nav: Record<string, number>, footer: Record<string, number> = {}, prod = 200) {
  const links = (o: object) => Object.keys(o).map((p) => `<a href="${p}">${p}</a>`).join("");
  const html = `<html><body><header><nav>${links(nav)}</nav></header><footer>${links(footer)}</footer></body></html>`;
  const answers = { ...nav, ...footer };
  const { restore } = mockFetch((url) => {
    const u = new URL(url);
    return { status: u.origin === PROD ? prod : (answers[u.pathname] ?? 200), body: "" };
  });
  try {
    const ctx = makeContext({
      prodPages: [makePageCapture({ side: "prod", url: `${PROD}/`, finalUrl: `${PROD}/`, html })],
      candPages: [makePageCapture({ side: "cand", url: `${CAND}/`, finalUrl: `${CAND}/`, html })],
    });
    const issues = [...(await navLinksHealth(ctx)).issues, ...(await footerLinksHealth(ctx)).issues];
    put(`runs/${id}/report.json`, {
      ...{ timestamp: "2026-11-10T00:00:00.000Z", prodUrl: PROD, candUrl: CAND, issues },
    });
    return issues;
  } finally {
    restore();
  }
}
const add = (ids: string[], seen = new Set<string>()) =>
  addMissingPages(dir, join(dir, "no-output"), ids, seen);

describe("a page production has and the plan lacks", () => {
  it("is added as pending, from the header and the footer, and no other row moves", async () => {
    const before = plan();
    await measured("r1", { "/stores": 404 }, { "/our-story/": 410 });
    const seen = new Set<string>();
    expect(add(["r1"], seen).sort()).toEqual(["/our-story", "/stores"]);
    const after = plan();
    expect(after.pages.slice(0, 3)).toEqual(before.pages);
    expect(after.components).toEqual(before.components);
    expect(after.pages.slice(3)).toHaveLength(2);
    for (const p of after.pages.slice(3)) expect(p).toMatchObject({ status: "pending" });
    const said = readEvents(dir).filter((e) => e.type === "plan-page-added");
    expect(said.map((e) => e.linkedFrom)).toEqual(["/", "/"]);
    // Read again, by this loop or by one started later: nothing is added twice.
    expect([add(["r1"], seen), add(["r1"])]).toEqual([[], []]);
  });

  it("FALSE POSITIVE: a page the owner skipped, a product, a file, an error and a page production lacks", async () => {
    const before = paths();
    const issues = await measured("r1", { "/left-out": 404, "/hat/p": 404, "/rules.pdf": 404, "/slow": 500 });
    // The findings are there: what keeps the plan as it is is the rule, not an empty measurement.
    expect(issues.length).toBeGreaterThanOrEqual(4);
    expect(add(["r1"])).toEqual([]);
    expect((await measured("r2", { "/old": 404 }, {}, 404)).length).toBeGreaterThan(0);
    expect(add(["r2"])).toEqual([]);
    expect(paths()).toEqual(before);
  });

  it("only inside the route list, and not at all while it cannot be read", async () => {
    await measured("r1", { "/stores": 404, "/blog": 404 });
    writeFileSync(join(dir, "routes.json"), "{");
    const seen = new Set<string>();
    expect(add(["r1"], seen)).toEqual([]);
    put("routes.json", { version: 1, allow: ["/", "/stores"] });
    expect(add(["r1"], seen)).toEqual(["/stores"]);
  });

  it("a sign-in page is not added with the login left out", async () => {
    await measured("r1", { "/login": 404 });
    put("capabilities.json", { enabled: { login: false }, reasons: { login: "no test account" } });
    expect(add(["r1"])).toEqual([]);
    put("capabilities.json", { enabled: { login: true } });
    expect(add(["r1"])).toEqual(["/login"]);
  });
});
