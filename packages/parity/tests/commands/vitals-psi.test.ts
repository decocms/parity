import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { vitalsCommand } from "../../src/commands/vitals.ts";
import { type MockResponse, mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const lab = (lcp: number) => ({
  lighthouseResult: {
    audits: {
      "largest-contentful-paint": { numericValue: lcp },
      "cumulative-layout-shift": { numericValue: 0.01 },
      "first-contentful-paint": { numericValue: 900 },
      "server-response-time": { numericValue: 200 },
    },
    categories: { performance: { score: 0.9 } },
  },
});
const ok = (lcp: number): MockResponse => ({ status: 200, body: JSON.stringify(lab(lcp)) });
const bad = (message: string): MockResponse => ({
  status: 400,
  body: JSON.stringify({ error: { message } }),
});

/** Route a PSI call by the site it measures (cand vs prod), page and strategy. */
const route =
  (fn: (u: { site: "prod" | "cand"; page: string; strategy: string }) => MockResponse) =>
  (raw: string) => {
    const q = new URL(raw).searchParams;
    const target = new URL(q.get("url")!);
    return fn({
      site: target.host.startsWith("cand") ? "cand" : "prod",
      page: target.pathname,
      strategy: q.get("strategy")!,
    });
  };

const tmp = makeTmpDir("parity-psi-cmd-");
let mock: ReturnType<typeof mockFetch>;
afterEach(() => {
  mock?.restore();
  vi.restoreAllMocks();
});
const base = {
  prod: "https://prod.example",
  cand: "https://cand.example",
  output: tmp.path,
  psi: true,
};
const quiet = () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(console, "log").mockImplementation(() => {});
};
const runDirs = () =>
  existsSync(join(tmp.path, "runs")) ? readdirSync(join(tmp.path, "runs")) : [];

describe("vitals --psi (#504)", () => {
  it("refuses a localhost cand before doing any work", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await vitalsCommand({
      ...base,
      cand: "http://localhost:5173",
      viewports: "mobile",
    });
    expect(code).toBe(2);
    expect(String(err.mock.calls[0]?.[0])).toContain("localhost");
  });

  it("reading nothing exits 2 and writes no report that could render as a pass", async () => {
    quiet();
    mock = mockFetch(route(() => bad("FAILED_DOCUMENT_REQUEST")));
    const before = runDirs().length;
    const code = await vitalsCommand({ ...base, viewports: "mobile", urls: "/" });
    expect(code).toBe(2);
    for (const d of runDirs().slice(before)) {
      expect(existsSync(join(tmp.path, "runs", d, "report.json"))).toBe(false);
      expect(existsSync(join(tmp.path, "runs", d, "vitals.json"))).toBe(false);
    }
  });

  it("a withheld page gets one inconclusive issue per viewport, keyed path::viewport", async () => {
    quiet();
    mock = mockFetch(
      route((u) =>
        u.site === "cand" && u.page === "/b" ? bad("FAILED_DOCUMENT_REQUEST") : ok(1500),
      ),
    );
    const before = runDirs();
    const code = await vitalsCommand({ ...base, viewports: "mobile,desktop", urls: "/,/b" });
    expect(code).toBe(0);
    const dir = runDirs().find((d) => !before.includes(d))!;
    const report = JSON.parse(readFileSync(join(tmp.path, "runs", dir, "report.json"), "utf8"));
    const psi = report.issues.filter((i: { id: string }) => i.id.startsWith("vitals-psi-error:"));
    expect(psi.map((i: { page: string }) => i.page).sort()).toEqual(["/b::desktop", "/b::mobile"]);
    expect(psi[0].details).toContain("FAILED_DOCUMENT_REQUEST");
    expect(psi.every((i: { inconclusive: boolean }) => i.inconclusive)).toBe(true);
  });

  it("--viewports desktop is judged by a desktop check, not skipped past a mobile-only one", async () => {
    quiet();
    mock = mockFetch(route((u) => ok(u.site === "cand" ? 9000 : 1500)));
    const before = runDirs();
    const code = await vitalsCommand({ ...base, viewports: "desktop", urls: "/" });
    expect(code).toBe(0);
    const dir = runDirs().find((d) => !before.includes(d))!;
    const report = JSON.parse(readFileSync(join(tmp.path, "runs", dir, "report.json"), "utf8"));
    const desk = report.checks.find((c: { name: string }) => c.name === "web-vitals-desktop");
    expect(desk.status).toBe("fail");
    expect(desk.compared).toBe(1);
    expect(report.checks.some((c: { name: string }) => c.name === "web-vitals-mobile")).toBe(false);
  });
});
