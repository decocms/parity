import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as declaredRead from "../../src/migrate/declared-read.ts";
import { READING_FILE, redoPlan } from "../../src/migrate/plan-redo.ts";
import { type MigrationPlan, loadPlan, savePlan } from "../../src/migrate/plan.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { acmeHelp, acmeHome } from "../helpers/io-page.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// Counted, never replaced: every read still runs the real one.
vi.mock("../../src/migrate/declared-read.ts", async (real) => {
  const m = await real<typeof import("../../src/migrate/declared-read.ts")>();
  return { ...m, declaredFromRecording: vi.fn(m.declaredFromRecording) };
});
const reads = vi.mocked(declaredRead.declaredFromRecording);

const PROD = "https://www.example.com";
const plan = (): MigrationPlan =>
  ({
    url: PROD,
    timestamp: "2027-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "live", dir: null, notes: [] },
    target: { name: "tanstack-deco" },
    pages: [
      { path: "/", kind: "home", status: "pending", components: ["menu"] },
      { path: "/help", kind: "other", status: "pending", components: [] },
    ],
    components: [
      {
        ...{ name: "menu", role: "menu", scope: "global", origin: "live-only", status: "pending" },
        ...{ file: null, selector: "#header-menu", nameFrom: "heuristic" },
        ...{ reference: null, verified: null },
      },
    ],
  }) as MigrationPlan;

/** A recording of production on disk, as `run --record` leaves it: what the kept reading is keyed on. */
function record(dir: string, pages: Record<string, string>) {
  const golden = join(dir, "golden");
  // A new recording replaces the old one whole (`golden replace`).
  rmSync(golden, { recursive: true, force: true });
  const prodPages = Object.entries(pages).map(([path, html]) =>
    makePageCapture({ url: `${PROD}${path}`, pass: "visual", html, screenshotPath: "/none.png" }),
  );
  saveCheckContext(golden, makeContext({ prodPages }), { prodUrl: PROD, candUrl: PROD });
  saveFetchLog(golden, { formatVersion: 2, entries: [] });
}

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("plan-redo-reading-");
  savePlan(tmp.path, plan());
  record(tmp.path, { "/": acmeHome(), "/help": acmeHelp() });
  reads.mockClear();
});
afterEach(() => {
  vi.useRealTimers();
  tmp.cleanup();
});

const redo = (write = false) => {
  const r = redoPlan(tmp.path, { write, now: new Date("2027-01-02T00:00:00Z") });
  if ("unavailable" in r) throw new Error(r.unavailable);
  return r;
};

describe("the redo keeps what its preview read for the apply", () => {
  it("reads the recorded pages once for a preview and its apply, and writes what a fresh read writes", () => {
    // A capture made from nothing is stamped with the clock: the same clock for both applies.
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2027-01-02T00:00:00Z") });
    expect(redo().pages.read).toBe(2);
    const applied = redo(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(applied.written).toBe(true);
    expect(applied.captures?.written).toBeGreaterThan(0);
    const manifest = join("migrate", "www.example.com", "manifest.json");
    const kept = ["migration-plan.json", manifest].map((f) =>
      readFileSync(join(tmp.path, f), "utf8"),
    );

    // The same apply with nothing kept, from the same start: the files byte for byte, and what it says.
    savePlan(tmp.path, plan());
    rmSync(join(tmp.path, "migrate"), { recursive: true });
    writeFileSync(join(tmp.path, READING_FILE), "");
    const fresh = redo(true);
    expect(reads).toHaveBeenCalledTimes(2);
    expect(
      ["migration-plan.json", manifest].map((f) => readFileSync(join(tmp.path, f), "utf8")),
    ).toEqual(kept);
    expect(fresh).toEqual(applied);
  });

  it("reads again when the recording, the plan's pages, the row selectors or the route list changed", () => {
    redo();
    expect(reads).toHaveBeenCalledTimes(1);
    redo();
    expect(reads).toHaveBeenCalledTimes(1);

    // A new recording, of the same pages: a reading of the old one says nothing about it.
    record(tmp.path, { "/": acmeHome() });
    expect(redo().pages.unread.map((p) => p.path)).toEqual(["/help"]);
    expect(reads).toHaveBeenCalledTimes(2);

    const more = plan();
    more.pages.push({ path: "/new", kind: "other", status: "pending", components: [] } as never);
    savePlan(tmp.path, more);
    redo();
    expect(reads).toHaveBeenCalledTimes(3);

    (more.components[0] as { selector: string }).selector = "header.site-header";
    savePlan(tmp.path, more);
    redo();
    expect(reads).toHaveBeenCalledTimes(4);

    writeFileSync(join(tmp.path, "routes.json"), JSON.stringify({ allow: ["/"], deny: [] }));
    redo();
    expect(reads).toHaveBeenCalledTimes(5);
  });

  it("a lease or a status written between preview and apply keeps the reading, and the apply merges onto it", () => {
    redo();
    const leased = plan();
    (leased.pages[1] as { status: string }).status = "code";
    savePlan(tmp.path, leased);
    redo(true);
    expect(reads).toHaveBeenCalledTimes(1);
    expect(loadPlan(tmp.path)?.pages.find((p) => p.path === "/help")?.status).toBe("code");
  });

  it("a kept reading nobody can parse is read again, never taken for an empty one", () => {
    redo();
    writeFileSync(join(tmp.path, READING_FILE), '{"key":');
    expect(redo().pages.read).toBe(2);
    expect(reads).toHaveBeenCalledTimes(2);
  });
});
