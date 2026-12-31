import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import {
  type Merger,
  type PrFacts,
  type Verdict,
  ghMerger,
  hubMerge,
} from "../../src/hub/auto-merge.ts";
import { readEvents } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const SHA = "a".repeat(40);
const MOVED = "b".repeat(40);
const CONFIRMED = "2026-01-01T00:00:00.000Z";

/** A migration on its own branch of an existing repository, whose contract lets the hub merge there. */
const state = (
  merge: object | null = { by: "hub", repo: "acme/store", base: "parity/migration" },
) => ({
  target: { repo: "acme/store", branch: "parity/migration", defaultBranch: "main" },
  autonomy: { mode: "autonomous", confirmedAt: CONFIRMED, contract: merge ? { merge } : {} },
});
const passed: Verdict[] = [
  { step: "build", outcome: "ok", sha: SHA, id: "c-build" },
  { step: "reviewer", outcome: "ok", sha: SHA, id: "d-review" },
  { step: "qa", outcome: "ok", sha: SHA, id: "d-qa" },
];
const pr = (over: Partial<PrFacts> = {}): PrFacts => ({
  ...{ repo: "acme/store", base: "parity/migration", head: SHA, state: "open", mergeable: true },
  ...{ defaultBranch: "main", checks: [] },
  ...over,
});

let dir: string;
let cleanup: () => void;
let merged: Array<[string, number, string]>;
let read: number;
const merger = (facts: PrFacts | Error = pr()): Merger => ({
  read: async () => {
    read++;
    if (facts instanceof Error) throw facts;
    return facts;
  },
  merge: async (repo, n, sha) => {
    merged.push([repo, n, sha]);
  },
});
const ask = (o: { st?: object; verdicts?: Verdict[]; m?: Merger; prRepo?: string } = {}) =>
  hubMerge(
    {
      dir,
      state: o.st ?? state(),
      pr: 7,
      prRepo: o.prRepo ?? "acme/store",
      verdicts: o.verdicts ?? passed,
      what: "page /: C-1",
    },
    o.m ?? merger(),
  );
const refusals = () => readEvents(dir).filter((e) => e.type === "merge-refused");

beforeEach(() => {
  ({ path: dir, cleanup } = makeTmpDir("auto-merge-"));
  merged = [];
  read = 0;
});
afterEach(() => cleanup());

describe("hubMerge", () => {
  it("merges the judged head into the contract's branch, pinned to it, and says what it stood on", async () => {
    const r = await ask();
    expect(r).toEqual({ status: "merged", repo: "acme/store", base: "parity/migration", sha: SHA });
    expect(merged).toEqual([["acme/store", 7, SHA]]);
    const e = readEvents(dir).filter((x) => x.type === "hub-merged");
    expect(e).toHaveLength(1);
    expect(e[0]).toMatchObject({
      ...{ pr: 7, repo: "acme/store", base: "parity/migration", sha: SHA },
      verdicts: [
        { step: "reviewer", id: "d-review" },
        { step: "qa", id: "d-qa" },
        { step: "build", id: "c-build" },
      ],
      // No CI is not green: the event says what stood for it.
      ci: expect.stringMatching(/^none: the hub's own build/),
    });
  });

  it("takes the deterministic check for QA, and green CI as green", async () => {
    const verdicts = passed.map((v) => (v.step === "qa" ? { ...v, step: "deterministic" } : v));
    const m = merger(pr({ checks: [{ name: "ci", state: "green" }] }));
    expect(await ask({ verdicts, m })).toMatchObject({ status: "merged" });
    expect(readEvents(dir).find((x) => x.type === "hub-merged")?.ci).toBe("1 green");
  });

  it("merges into the default branch of a repository the hub created", async () => {
    emitEvent(dir, "target-repo-created", { repo: "acme/store", by: "contract" });
    const st = state({ by: "hub", repo: "acme/store", base: "main" });
    expect(await ask({ st, m: merger(pr({ base: "main" })) })).toMatchObject({ status: "merged" });
  });

  it("merges into the default branch of a repository the person ticked as the migration's own", async () => {
    const st = state({ by: "hub", repo: "acme/store", base: "main", migrationOnly: true });
    expect(await ask({ st, m: merger(pr({ base: "main" })) })).toMatchObject({ status: "merged" });
  });

  describe("refuses, merges nothing and says why", () => {
    const refused = async (r: Awaited<ReturnType<typeof ask>>, why: RegExp) => {
      expect(r.status).toBe("refused");
      expect("reason" in r && r.reason).toMatch(why);
      expect(merged).toEqual([]);
      expect(refusals()).toHaveLength(1);
      expect(refusals()[0]?.reason).toMatch(why);
    };

    it("a PR of another repository than the contract's, as GitHub reads it", async () => {
      await refused(
        await ask({ m: merger(pr({ repo: "acme/other" })) }),
        /merges into acme\/other/,
      );
    });

    it("a PR the caller knows in another repository, without reading GitHub", async () => {
      await refused(await ask({ prRepo: "acme/other" }), /is in acme\/other, not in acme\/store/);
      expect(read).toBe(0);
    });

    it("a PR into another base than the contract's", async () => {
      await refused(await ask({ m: merger(pr({ base: "release" })) }), /merges into release/);
    });

    it("the default branch of an existing repository, even when the contract names it", async () => {
      const st = state({ by: "hub", repo: "acme/store", base: "main" });
      await refused(
        await ask({ st, m: merger(pr({ base: "main" })) }),
        /main is the default branch/,
      );
      expect(read).toBe(0);
    });

    it("the default branch of an existing repository GitHub names, when the state does not", async () => {
      const st = { ...state({ by: "hub", repo: "acme/store", base: "main" }), target: {} };
      await refused(
        await ask({ st, m: merger(pr({ base: "main" })) }),
        /main is the default branch/,
      );
    });

    it("the branch production deploys from", async () => {
      const st = state({ by: "hub", repo: "acme/store", base: "live" });
      Object.assign(st.target, { productionBranch: "live" });
      await refused(await ask({ st, m: merger(pr({ base: "live" })) }), /production deploys from/);
    });

    it("a head that moved after the review", async () => {
      await refused(
        await ask({ m: merger(pr({ head: MOVED })) }),
        /head is bbbbbbbb, not aaaaaaaa/,
      );
    });

    it("verdicts about different commits", async () => {
      const verdicts = [...passed, { step: "build", outcome: "ok", sha: MOVED, id: "c-build-2" }];
      await refused(await ask({ verdicts }), /judged different commits/);
    });

    it("a verdict that names no commit", async () => {
      const verdicts = passed.map((v) => (v.step === "reviewer" ? { ...v, sha: undefined } : v));
      await refused(await ask({ verdicts }), /review verdict names no commit/);
    });

    it("no QA verdict", async () => {
      const verdicts = passed.filter((v) => v.step !== "qa");
      await refused(await ask({ verdicts }), /there is no QA verdict/);
      expect(read).toBe(0);
    });

    it("an inconclusive verdict", async () => {
      const verdicts = passed.map((v) =>
        v.step === "qa" ? { ...v, step: "deterministic", outcome: "inconclusive" } : v,
      );
      await refused(await ask({ verdicts }), /QA verdict is inconclusive, not a pass/);
    });

    it("a step of the caller's route that did not pass", async () => {
      const r = await hubMerge(
        {
          dir,
          state: state(),
          pr: 7,
          prRepo: "acme/store",
          verdicts: passed,
          extra: ["gate"],
          what: "x",
        },
        merger(),
      );
      await refused(r, /there is no gate verdict/);
    });

    it("a PR GitHub could not be read for", async () => {
      await refused(
        await ask({ m: merger(new Error("HTTP 502")) }),
        /could not be read from GitHub: HTTP 502/,
      );
    });

    it("red or pending checks, a conflict, a mergeability not known yet, a closed PR", async () => {
      const cases: Array<[Partial<PrFacts>, RegExp]> = [
        [{ checks: [{ name: "lint", state: "red" }] }, /checks failed .*lint/],
        [{ checks: [{ name: "e2e", state: "pending" }] }, /checks still run .*e2e/],
        [{ mergeable: false }, /conflicts with parity\/migration/],
        [{ mergeable: null }, /has not said whether/],
        [{ state: "closed" }, /PR 7 is closed/],
      ];
      expect(cases).toHaveLength(5);
      for (const [over, why] of cases) {
        const r = await ask({ m: merger(pr(over)) });
        expect(r.status).toBe("refused");
        expect("reason" in r && r.reason).toMatch(why);
      }
      expect(merged).toEqual([]);
    });

    it("a merge GitHub refused", async () => {
      const m = {
        ...merger(),
        merge: async () => {
          throw new Error("Head branch was modified");
        },
      };
      await refused(await ask({ m }), /GitHub refused the merge of PR 7: Head branch was modified/);
    });
  });

  describe("leaves it to a person, as before, with no event", () => {
    it("a contract confirmed before the setting existed", async () => {
      const r = await ask({ st: state(null) });
      expect(r).toEqual({
        status: "off",
        reason: expect.stringMatching(/confirmed before the hub could merge/),
      });
      expect(read).toBe(0);
      expect(merged).toEqual([]);
      expect(refusals()).toEqual([]);
    });

    it("a contract that says a person merges", async () => {
      expect(await ask({ st: state({ by: "person" }) })).toMatchObject({ status: "off" });
      expect(merged).toEqual([]);
    });

    it("a contract not confirmed", async () => {
      const st = state();
      st.autonomy.confirmedAt = undefined as unknown as string;
      expect(await ask({ st })).toMatchObject({ status: "off" });
      expect(merged).toEqual([]);
    });
  });
});

describe("ghMerger", () => {
  it("reads base, head, mergeability and checks, and merges pinned to the sha", async () => {
    const calls: string[][] = [];
    const replies: Record<string, unknown> = {
      "repos/acme/store/pulls/7": {
        ...{ state: "open", merged: false, mergeable: true, head: { sha: SHA } },
        base: {
          ref: "parity/migration",
          repo: { full_name: "acme/store", default_branch: "main" },
        },
      },
      [`repos/acme/store/commits/${SHA}/check-runs?per_page=100`]: {
        check_runs: [
          { name: "build", status: "completed", conclusion: "success" },
          { name: "e2e", status: "in_progress", conclusion: null },
        ],
      },
      [`repos/acme/store/commits/${SHA}/status`]: {
        statuses: [{ context: "deploy", state: "failure" }],
      },
    };
    const m = ghMerger(async (args) => {
      calls.push(args);
      return JSON.stringify(replies[args.at(-1) as string] ?? {});
    });
    expect(await m.read("acme/store", 7)).toEqual({
      ...{
        repo: "acme/store",
        base: "parity/migration",
        head: SHA,
        state: "open",
        mergeable: true,
      },
      defaultBranch: "main",
      checks: [
        { name: "build", state: "green" },
        { name: "e2e", state: "pending" },
        { name: "deploy", state: "red" },
      ],
    });
    await m.merge("acme/store", 7, SHA);
    expect(calls.at(-1)).toEqual([
      ...["api", "-X", "PUT", "repos/acme/store/pulls/7/merge"],
      ...["-f", `sha=${SHA}`, "-f", "merge_method=squash"],
    ]);
  });

  it("throws when GitHub does not name the default branch: it is never taken for another", async () => {
    const m = ghMerger(async () =>
      JSON.stringify({
        state: "open",
        head: { sha: SHA },
        base: { ref: "x", repo: { full_name: "acme/store" } },
      }),
    );
    await expect(m.read("acme/store", 7)).rejects.toThrow(/did not name/);
  });
});
