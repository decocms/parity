import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import {
  type PerfOptDeps,
  judge,
  lastPerfOptimization,
  runPerfOptimization,
} from "../../src/hub/go-live-perf.ts";
import type { TaskResult, WorkerTask } from "../../src/hub/worker.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
const put = (name: string, v: unknown) => {
  mkdirSync(dirname(join(dir, name)), { recursive: true });
  writeFileSync(join(dir, name), JSON.stringify(v));
};
const CAND = "https://cand.example.com";
const PREVIEW = "https://pr-7.example.com";

beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  put("migration-plan.json", {
    url: "https://shop.example.com",
    timestamp: "2026-01-01T00:00:00.000Z",
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "tanstack-deco" },
    pages: [
      { path: "/", kind: "home", status: "done" },
      { path: "/c", kind: "plp", status: "done" },
    ],
    components: [],
  });
  put("migration.json", {
    ...{ phase: "go-live", round: 4 },
    source: { prodUrl: "https://shop.example.com" },
    target: { repo: "acme/store", branch: "parity/migration" },
    parity: { preview: CAND },
  });
});
afterEach(() => tmp.cleanup());

let n = 0;
/** What `parity vitals` leaves: a report with Lighthouse scores per side, and its vitals.json. */
const vitals =
  (scores: Record<string, [number | null, number | null]>, opportunities: object[] = []) =>
  () => {
    const id = `v-${++n}`;
    const side = (s: "prod" | "cand", i: 0 | 1) => ({
      ...{ flow: "homepage", side: s, viewport: "mobile" },
      pages: Object.entries(scores).map(([p, v]) => ({
        url: `https://${s}.example.com${p}`,
        lhScores: { performance: v[i] },
      })),
    });
    put(`runs/${id}/report.json`, {
      timestamp: new Date().toISOString(),
      flowCaptures: [side("prod", 0), side("cand", 1)],
    });
    put(`runs/${id}/vitals.json`, { opportunities });
  };
const OPP = {
  id: "unused-javascript",
  title: "Reduce unused JS",
  savingsMs: 900,
  savingsBytes: 120_000,
};

function deps(o: {
  vitals: Array<() => void>;
  agent?: TaskResult["status"];
  preview?: Array<{ url: string } | { failed: string } | null>;
  create?: { exit: number; out: string; err: string };
}) {
  const verbs: string[] = [];
  const tasks: WorkerTask[] = [];
  const vitalsArgs: string[][] = [];
  const d: PerfOptDeps = {
    env: { GH_TOKEN: "org-token" },
    pollMs: 0,
    parity: async (args) => {
      verbs.push(args[0] as string);
      vitalsArgs.push(args);
      o.vitals.shift()?.();
      return { exit: 0, out: "" };
    },
    worker: {
      run: async (t) => {
        tasks.push(t);
        verbs.push("dispatch");
        return { status: o.agent ?? "done" };
      },
      close: async () => [],
    },
    github: {
      find: async () => null,
      head: async () => ({ branch: "parity/perf-optimization", sha: "abcdef1234" }),
      preview: async () => (o.preview ? (o.preview.shift() ?? null) : { url: PREVIEW }),
    },
    run: async (argv, x) => {
      verbs.push(argv.slice(0, 3).join(" "));
      expect(x.env).toEqual({ GH_TOKEN: "org-token" });
      return o.create ?? { exit: 0, out: "https://github.com/acme/store/pull/7\n", err: "" };
    },
  };
  return { d, verbs, tasks, vitalsArgs };
}

describe("the one perf optimization", () => {
  it("dispatches perf-optimizer on its branch, opens the PR to the migration branch, and keeps a measured gain", async () => {
    const x = deps({
      vitals: [
        vitals({ "/": [50, 50], "/c": [40, 40] }, [OPP]),
        vitals({ "/": [50, 62], "/c": [40, 49] }),
      ],
    });
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({
      status: "improved",
      kept: true,
      pr: 7,
      before: { opportunities: 1 },
    });
    expect(x.verbs).toEqual(["vitals", "dispatch", "gh pr create", "vitals"]);
    expect(x.tasks[0]).toMatchObject({
      branch: "parity/perf-optimization",
      write: true,
      job: { agent: "perf-optimizer" },
    });
    expect((x.tasks[0]?.job as { prompt: string }).prompt).toContain("unused-javascript");
    // Before and after in one run: the migration branch's deploy against the PR's.
    expect(x.vitalsArgs[1]?.slice(0, 5)).toEqual(["vitals", "--prod", CAND, "--cand", PREVIEW]);
    // Once per run.
    const again = deps({ vitals: [] });
    expect((await runPerfOptimization({ dir }, again.d)).status).toBe("improved");
    expect(again.verbs).toEqual([]);
  });

  it("does not keep a move inside the noise as an improvement (false positive)", async () => {
    const x = deps({
      vitals: [vitals({ "/": [50, 50] }, [OPP]), vitals({ "/": [50, 53], "/c": [40, 42] })],
    });
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({ status: "flat", kept: false });
  });

  it("a page that fell makes it worse, whatever the average", async () => {
    expect(judge({ "/": { before: 50, after: 90 }, "/c": { before: 60, after: 50 } })).toEqual([
      "worse",
      "the score fell on /c -10",
    ]);
  });

  it("an after with no score is unmeasured, never kept", async () => {
    const x = deps({
      vitals: [vitals({ "/": [50, 50] }, [OPP]), vitals({ "/": [50, 70], "/c": [40, null] })],
    });
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({ status: "unmeasured", kept: false });
    expect(r.reason).toContain("/c");
    expect(judge({})[0]).toBe("unmeasured");
  });

  it("dispatches nothing when no opportunity is over the floor, and says the leg it did not run", async () => {
    const small = { ...OPP, savingsMs: 50, savingsBytes: 2_000 };
    const x = deps({ vitals: [vitals({ "/": [80, 80] }, [small])] });
    const r = await runPerfOptimization({ dir }, x.d);
    expect(r).toMatchObject({ status: "nothing", kept: false });
    expect(r.reason).toContain("render-location");
    expect(x.verbs).toEqual(["vitals"]);
  });

  it("goes on from its record while the deploy is not ready: no second measurement or dispatch", async () => {
    const first = deps({ vitals: [vitals({ "/": [50, 50] }, [OPP])], preview: [null] });
    const a = await runPerfOptimization({ dir }, first.d);
    expect(a).toMatchObject({ status: "inconclusive", pr: 7 });
    expect(a.reason).toContain("not ready");
    // On record, so the run can count the tries that did not end it.
    expect(lastPerfOptimization(readEvents(dir) as never)).toMatchObject({
      status: "inconclusive",
    });
    const second = deps({ vitals: [vitals({ "/": [50, 70], "/c": [40, 50] })] });
    const b = await runPerfOptimization({ dir }, second.d);
    expect(second.verbs).toEqual(["vitals"]);
    expect(b).toMatchObject({ status: "improved", pr: 7 });
  });

  it("waits for the PR's deploy in the same try, as the page loop does", async () => {
    const x = deps({
      vitals: [vitals({ "/": [50, 50] }, [OPP]), vitals({ "/": [50, 70], "/c": [40, 50] })],
      preview: [null, null, { url: PREVIEW }],
    });
    expect(await runPerfOptimization({ dir }, x.d)).toMatchObject({ status: "improved" });
  });

  it("a branch with no commit is nothing to measure", async () => {
    const x = deps({
      vitals: [vitals({ "/": [50, 50] }, [OPP])],
      create: {
        exit: 1,
        out: "",
        err: "No commits between parity/migration and parity/perf-optimization",
      },
    });
    expect(await runPerfOptimization({ dir }, x.d)).toMatchObject({
      status: "nothing",
      kept: false,
    });
  });

  it("does not measure a dev server", async () => {
    put("migration.json", {
      source: { prodUrl: "https://shop.example.com" },
      parity: { preview: "http://localhost:3000" },
    });
    const x = deps({ vitals: [] });
    expect(await runPerfOptimization({ dir }, x.d)).toMatchObject({
      status: "unmeasured",
      kept: false,
    });
    expect(x.verbs).toEqual([]);
  });
});
