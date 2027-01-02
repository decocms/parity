import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { goldenMeasureCommand } from "../../src/commands/golden.ts";
import { groupVariants } from "../../src/engine/ab-detect.ts";
import { readEvents, readJson } from "../../src/hub/data.ts";
import { runGolden } from "../../src/hub/golden-step.ts";
import { candidateOf, goldenDir } from "../../src/hub/page-loop-steps.ts";
import { PROD_VARIES_FILE } from "../../src/migrate/prod-varies.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://shop.example.com";
let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v));
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  mkdirSync(dir);
  put("migration.json", {
    autonomy: { mode: "autonomous", confirmedAt: "2026-12-30T10:00:00.000Z" },
    source: { prodUrl: PROD },
  });
  put("migration-plan.json", {
    ...{ url: PROD, timestamp: "t", source: {}, target: {}, components: [] },
    pages: [
      ...[
        { path: "/", kind: "home" },
        { path: "/p/shoe", kind: "pdp" },
      ],
      ...[
        { path: "/old", kind: "other", status: "skipped" },
        { path: "/blog", kind: "other" },
      ],
    ],
  });
  put("routes.json", { allow: ["/", "/p/**", "/old"], deny: [] });
});
afterEach(() => tmp.cleanup());

/** `parity run --record`, by the real writer: each page at mobile with the status given (0 = it did not load). */
function recorder(
  status: Record<string, number>,
  o: { fetches?: boolean; exit?: number; ab?: string; consent?: string } = {},
) {
  const calls: string[][] = [];
  const asked: string[][] = [];
  const opened: string[][] = [];
  const parity = async (args: string[]) => {
    if (args[0] === "ab-detect") {
      asked.push(args);
      return { exit: 2, out: o.ab ?? "", err: "" };
    }
    if (args[0] === "consent-detect") return { exit: 2, out: o.consent ?? "", err: "" };
    if (args[0] === "open-states") {
      opened.push(args);
      return { exit: 0, out: JSON.stringify({ openings: 3, opened: 2 }), err: "" };
    }
    // The comparison of the recording with itself: its own process in the hub, the same command here.
    if (args[0] === "golden") {
      const at = (flag: string) => args[args.indexOf(flag) + 1] as string;
      const ab = args.includes("--ab") ? { ab: at("--ab") } : {};
      const exit = await goldenMeasureCommand({ at: args[2] as string, outDir: at("--out-dir"), ...ab });
      return { exit, out: "", err: "" };
    }
    calls.push(args);
    const to = args[args.indexOf("--record") + 1] as string;
    const prodPages = Object.entries(status).map(([path, s]) =>
      makePageCapture({ url: `${PROD}${path}`, pass: "visual", pairKey: path, status: s }),
    );
    if (prodPages.length) {
      const ctx = makeContext({ prodPages, viewports: ["mobile"] });
      saveCheckContext(to, ctx, { prodUrl: PROD, candUrl: PROD });
      if (o.fetches !== false) saveFetchLog(to, { formatVersion: 1, entries: [] });
    }
    return { exit: o.exit ?? 0, out: "", err: "browser crashed" };
  };
  return { calls, asked, opened, parity };
}
const last = () => readEvents(dir).at(-1);
const state = () => readJson<Record<string, never>>(join(dir, "migration.json")) ?? {};

describe("production recorded once (#1078)", () => {
  it("records the plan's pages in scope against production itself, and says when and what it lacks", async () => {
    // Exit 1 is a verdict about production against itself: nothing here reads it.
    const r = recorder({ "/": 200, "/p/shoe": 503 }, { exit: 1 });
    const out = await runGolden({ dir }, r);
    expect(out).toMatchObject({ status: "recorded", pages: 1, missing: ["/p/shoe"] });
    expect(last()).toMatchObject({ type: "golden-end", recordedAt: expect.stringMatching(/^2\d/) });
    const argv = r.calls[0]?.join(" ");
    expect(argv).toContain(`run --prod ${PROD} --cand ${PROD} --pages /,/p/shoe `);
    expect(argv).toContain("--flows purchase-journey,plp,pdp,search --vitals-pages 1 --llm none");
    // The page it lacks is read on live production, and production never becomes the candidate.
    expect(goldenDir(dir, ["/"])).toBe(join(dir, "golden"));
    expect(goldenDir(dir, ["/", "/p/shoe"])).toBeUndefined();
    expect(candidateOf(state())).toBeUndefined();
    // The run's own report (a 100 of production against itself) and the scratch are gone.
    expect(readdirSync(join(dir, "migrate"))).toEqual([]);
  });

  describe("production under an A/B test", () => {
    /** `parity ab-detect --json`, by its real writer: one structure and its signals per session. */
    const report = (...s: Array<[string | null, string[]]>) =>
      JSON.stringify(
        groupVariants(
          PROD,
          null,
          s.map(([signature, signals], i) => ({ index: i + 1, signature, signals })),
        ),
      );
    const ends = async (ab: string) => {
      const r = recorder({ "/": 200, "/p/shoe": 200 }, { ab });
      const out = await runGolden({ dir }, r);
      const golden = (state() as { golden?: { ab?: unknown } }).golden;
      return { out, ab: golden?.ab, argv: r.calls[0]?.join(" ") ?? "", asked: r.asked };
    };

    it("pins the variant a cookie names, and writes the cookie's name only", async () => {
      const id = (n: number) => `cookie:vwo_id=visitor-${n}`;
      const a = "cookie:_abtest=secret-a";
      const got = await ends(
        report(["s1", [a, id(1)]], ["s2", ["cookie:_abtest=b", id(2)]], ["s1", [a, id(3)]]),
      );
      expect(got.asked).toEqual([["ab-detect", "--url", `${PROD}/`, "--json"]]);
      expect(got.argv).toContain("--prod-cookie _abtest=secret-a --cand-cookie _abtest=secret-a");
      expect(got.ab).toEqual({ verdict: "ab-detected", page: "/", cookie: "_abtest" });
      expect(JSON.stringify([state(), readEvents(dir)])).not.toContain("secret-a");
    });

    it("pins one of two buckets that render the same structure", async () => {
      const got = await ends(report(["s1", ["cookie:_abtest=a"]], ["s1", ["cookie:_abtest=b"]]));
      expect(got.argv).toContain("--prod-cookie _abtest=a");
      expect(got.ab).toEqual({ verdict: "possible", page: "/", cookie: "_abtest" });
    });

    it("records all the same, and says so, when no cookie names it or it could not be read", async () => {
      const varies = await ends(report(["s1", ["storage:exp=a"]], ["s2", []]));
      expect(varies.ab).toEqual({ verdict: "ab-detected", page: "/" });
      expect(varies.out.reason).toContain("production varies on /");
      for (const unread of ["", "{ not json }", report(["s1", []], [null, []])]) {
        rmSync(join(dir, "golden"), { recursive: true });
        const got = await ends(unread);
        expect(got.out).toMatchObject({ status: "recorded", ab: { verdict: "inconclusive" } });
        expect(got.out.reason).toContain("could not be read");
        expect(got.argv).not.toContain("cookie");
      }
      rmSync(join(dir, "golden"), { recursive: true });
      const none = await ends(report(["s1", []], ["s1", []]));
      expect(none.ab).toEqual({ verdict: "none", page: "/" });
    });

    it("leaves the variant a person pinned in .parityrc.json", async () => {
      const rc = { pin: { prod: { cookies: ["_abtest=b"] } } };
      writeFileSync(join(tmp.path, ".parityrc.json"), JSON.stringify(rc));
      const got = await ends(report(["s1", ["cookie:_abtest=a"]], ["s2", []]));
      expect([got.asked, got.ab]).toEqual([[], { verdict: "pinned", page: "/" }]);
      expect(got.argv).not.toContain("cookie");
    });
  });

  it("keeps the recording there is, and says when it was taken", async () => {
    mkdirSync(join(dir, "golden"));
    put("golden/context.json", { recordedAt: "2026-12-01T00:00:00.000Z" });
    const r = recorder({ "/": 200 });
    expect(await runGolden({ dir }, r)).toMatchObject({
      status: "kept",
      recordedAt: "2026-12-01T00:00:00.000Z",
    });
    expect(r.calls).toEqual([]);
  });

  describe("without the tag manager, and with the consent given", () => {
    const fact = () => readJson<Record<string, unknown>>(join(dir, "golden", "consent.json"));
    const base = { version: 1, url: `${PROD}/`, checkedAt: "2027-01-01T00:00:00.000Z" };

    it("records with a proven consent, and keeps what was found beside the recording", async () => {
      const found = {
        ...{ ...base, found: true, where: "storage", name: "acme_choice", accept: "A", reject: "B" },
        reason: "proven",
      };
      const r = recorder({ "/": 200 }, { consent: JSON.stringify(found) });
      const out = await runGolden({ dir }, r);
      expect(r.calls[0]?.join(" ")).toContain("--block-tags --consent storage:acme_choice=A ");
      expect(fact()).toEqual(found);
      expect(out.reason).toContain("the consent given by storage:acme_choice");
    });

    it("a consent not found, or not read, never fails the recording: the banner is clicked, and it says why", async () => {
      const none = JSON.stringify({ ...base, found: false, reason: "no consent banner was found" });
      // The last one claims a find and names nothing: not used.
      for (const consent of [none, "", "{ broken", JSON.stringify({ ...base, found: true })]) {
        rmSync(join(dir, "golden"), { recursive: true, force: true });
        const r = recorder({ "/": 200 }, { consent });
        const out = await runGolden({ dir }, r);
        expect(out).toMatchObject({ status: "recorded" });
        expect(out.reason).toContain("the consent banner clicked on each load");
        expect(r.calls[0]).toContain("--block-tags");
        expect(r.calls[0]).not.toContain("--consent");
        expect(fact()).toMatchObject({ found: false, reason: expect.stringMatching(/./) });
      }
    });
  });

  describe("what opens on a click (#908)", () => {
    it("records the openings into a new recording before it is adopted", async () => {
      const r = recorder({ "/": 200 });
      const out = await runGolden({ dir }, r);
      expect(out).toMatchObject({ status: "recorded" });
      expect(out.reason).toContain("3 opening(s) recorded open (2 opened)");
      expect(r.opened).toHaveLength(1);
      const at = r.opened[0]?.[r.opened[0].indexOf("--recording") + 1];
      expect(at).toContain("golden.recording");
      expect(r.opened[0]).toContain("--plan-dir");
    });

    it("adds only the openings to a kept recording that has none, and nothing to one that has them", async () => {
      mkdirSync(join(dir, "golden"));
      put("golden/context.json", { recordedAt: "2026-12-01T00:00:00.000Z" });
      const r = recorder({ "/": 200 });
      const kept = await runGolden({ dir }, r);
      expect(kept.reason).toContain("3 opening(s) recorded open");
      expect(r.calls).toEqual([]); // its pages are not recorded again
      expect(r.opened.map((a) => a[a.indexOf("--recording") + 1])).toEqual([join(dir, "golden")]);
      put("golden/open-states.json", { version: 1, states: [] });
      const again = recorder({ "/": 200 });
      await runGolden({ dir }, again);
      expect(again.opened).toEqual([]);
    });

    it("says it when the openings could not be recorded, and keeps the recording", async () => {
      const r = recorder({ "/": 200 });
      const parity = async (args: string[]) =>
        args[0] === "open-states" ? { exit: 1, out: "", err: "browser crashed" } : r.parity(args);
      const out = await runGolden({ dir }, { parity });
      expect(out).toMatchObject({ status: "recorded" });
      expect(out.reason).toContain("the openings were not recorded open");
    });
  });

  describe("where production differs from itself (#908)", () => {
    it("measures the recording against itself before adopting it, and the file moves with it", async () => {
      const out = await runGolden({ dir }, recorder({ "/": 200 }));
      expect(out).toMatchObject({ status: "recorded" });
      // The helper's recording holds production's first load only: nothing was compared, and it says so.
      expect(out.reason).toContain("was not checked (the recording holds no page loaded twice)");
      expect(out.reason).not.toContain("differs from itself on 0");
      expect(existsSync(join(dir, "golden", PROD_VARIES_FILE))).toBe(true);
    });

    it("keeps what production has against itself, and measures again a kept file from before that", async () => {
      const read = () =>
        readJson<{ findings?: Array<Record<string, unknown>> }>(
          join(dir, "golden", PROD_VARIES_FILE),
        );
      const r = recorder({ "/": 200 });
      // Only the second load of production logs an error.
      const parity = async (args: string[]) => {
        if (args[0] !== "run") return r.parity(args);
        const load = (text?: string) =>
          makePageCapture({
            ...{ url: `${PROD}/`, pass: "visual", pairKey: "/" },
            console: text ? [{ type: "error", text }] : [],
          });
        const to = args[args.indexOf("--record") + 1] as string;
        const candPages = [{ ...load("Error: the ad slot is empty"), side: "cand" as const }];
        saveCheckContext(to, makeContext({ prodPages: [load()], candPages }), {
          ...{ prodUrl: PROD, candUrl: PROD, checkNames: ["console-errors-baseline"] },
        });
        saveFetchLog(to, { formatVersion: 1, entries: [] });
        return { exit: 1, out: "", err: "" };
      };
      const out = await runGolden({ dir }, { parity });
      expect(out.reason).toContain("1 finding(s) of other checks against itself");
      const found = [{ check: "console-errors-baseline", page: "/", kind: "differs" }];
      expect(read()?.findings).toMatchObject(found);

      const { findings: _, ...old } = read() ?? {};
      put(`golden/${PROD_VARIES_FILE}`, old);
      expect(await runGolden({ dir }, { parity })).toMatchObject({ status: "kept" });
      expect(read()?.findings).toMatchObject(found);
    });

    it("records all the same when the measurement fails, and says it was not checked", async () => {
      const measure = async () => {
        throw new Error("no disk");
      };
      const out = await runGolden({ dir }, { ...recorder({ "/": 200 }), measure });
      expect(out).toMatchObject({ status: "recorded" });
      expect(out.reason).toContain("whether production varies by itself was not checked (no disk)");
    });

    it("compares it in a process of its own, and a comparison that dies there is said, never 'steady'", async () => {
      const r = recorder({ "/": 200 });
      const apart: string[][] = [];
      const parity = async (args: string[]) => {
        if (args[0] !== "golden") return r.parity(args);
        apart.push(args);
        return { exit: null, out: "", err: "killed" };
      };
      const out = await runGolden({ dir }, { ...r, parity });
      expect(apart[0]?.slice(0, 2)).toEqual(["golden", "measure"]);
      expect(out).toMatchObject({ status: "recorded" });
      expect(out.reason).toContain("was not checked");
      expect(existsSync(join(dir, "golden", PROD_VARIES_FILE))).toBe(false);
    });

    it("measures a kept recording that never was, and only that one", async () => {
      mkdirSync(join(dir, "golden"));
      put("golden/context.json", { recordedAt: "2026-12-01T00:00:00.000Z" });
      const seen: string[] = [];
      const measure = async (at: string) => {
        seen.push(at);
        return null;
      };
      const kept = await runGolden({ dir }, { ...recorder({ "/": 200 }), measure });
      expect(kept.reason).toContain("is kept; whether production varies by itself was not checked");
      expect(seen).toEqual([join(dir, "golden")]);
      put(`golden/${PROD_VARIES_FILE}`, {
        ...{ version: 1, recordedAt: "t", measuredAt: "t", seen: "s", kept: "k", maxShare: 0.33 },
        findings: [],
        pages: [
          {
            key: "/::mobile",
            page: "/",
            viewport: "mobile",
            state: "varies",
            regions: [{ x: 0, y: 0, width: 1, height: 1, type: "t", summary: "s" }],
          },
        ],
      });
      const again = await runGolden({ dir }, { ...recorder({ "/": 200 }), measure });
      expect(again.reason).toContain(
        "production differs from itself on 1 of 1 page view(s) (1 region(s))",
      );
      expect(seen).toHaveLength(1);
    });
  });

  it("installs nothing that no gate could read: no page held, cut short, or not written", async () => {
    const cases = [
      [recorder({ "/": 0, "/p/shoe": 500 }), "answered for none of the 2"],
      [recorder({ "/": 200 }, { fetches: false }), "left no recording"],
      [recorder({}, { exit: 2 }), "left no recording (exit 2): browser crashed"],
    ] as const;
    for (const [r, reason] of cases) {
      expect(await runGolden({ dir }, r)).toMatchObject({
        status: "failed",
        reason: expect.stringContaining(reason),
      });
      expect(existsSync(join(dir, "golden"))).toBe(false);
    }
  });

  it("does not start without a confirmed contract", async () => {
    put("migration.json", { source: { prodUrl: PROD } });
    const r = recorder({ "/": 200 });
    expect(await runGolden({ dir }, r)).toMatchObject({ status: "failed" });
    expect(r.calls).toEqual([]);
  });
});
