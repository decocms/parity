import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { componentCard, warmCardPr } from "../../src/hub/card.ts";
import { type GitAccess, gitScopeKey, withGitAccess } from "../../src/hub/org-git.ts";
import { peekPr, prCtx, setGhRunner, warmPrs } from "../../src/hub/pr-state.ts";
import { createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

afterEach(() => setGhRunner());

const disk = (dir: string) => JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8"));
const put = (dir: string, prs: Record<string, unknown>) =>
  writeFileSync(join(dir, "pr-state.json"), JSON.stringify({ prs }));
const ghJson = (o: Record<string, unknown>) =>
  JSON.stringify({ title: "t", url: "https://github.com/o/r/pull/7", additions: 5, ...o });

describe("pr-state disk cache", () => {
  it("a settled state on disk beats an in-memory open one", async () => {
    const tmp = makeTmpDir("prs-disk-wins");
    const dir = tmp.path;
    const ctx = { repo: "o/r", dir };
    setGhRunner(async () => ghJson({ state: "OPEN" }));
    await warmPrs(ctx, [7]); // memory: open, fresh
    expect(peekPr(ctx, 7).state).toBe("open");
    put(dir, {
      "7": {
        at: Date.now(),
        info: { number: 7, state: "merged", mergedAt: "2026-01-01T00:00:00Z" },
      },
    }); // the hook saw the merge
    expect(peekPr(ctx, 7).state).toBe("merged");
    tmp.cleanup();
  });

  it("a partial settled entry (from the hook) is shown, then replaced by one full fetch", async () => {
    const tmp = makeTmpDir("prs-partial");
    const dir = tmp.path;
    const ctx = { repo: "o/r", dir };
    put(dir, {
      "7": { at: Date.now() - 600_000, info: { number: 7, state: "merged", partial: true } },
    });
    let asked = 0;
    setGhRunner(async () => {
      asked++;
      return ghJson({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" });
    });
    expect(peekPr(ctx, 7).state).toBe("merged"); // answers at once with what there is
    await warmPrs(ctx, [7]);
    expect(asked).toBe(1);
    expect(disk(dir).prs["7"].info).toMatchObject({ state: "merged", additions: 5 });
    expect(disk(dir).prs["7"].info.partial).toBeUndefined();
    peekPr(ctx, 7);
    await warmPrs(ctx, [7]);
    expect(asked).toBe(1); // full + settled is permanent
    tmp.cleanup();
  });

  it("a batch of PRs reaches the disk in one write, and reads parse the file once", async () => {
    const tmp = makeTmpDir("prs-batch");
    const dir = tmp.path;
    const ctx = { repo: "o/r", dir };
    setGhRunner(async (a) => ghJson({ state: "OPEN", url: `https://github.com/o/r/pull/${a[2]}` }));
    await warmPrs(ctx, [1, 2, 3, 4]);
    expect(Object.keys(disk(dir).prs).sort()).toEqual(["1", "2", "3", "4"]);
    // one rewrite: every entry carries the same stamp
    expect(new Set(Object.values<{ at: number }>(disk(dir).prs).map((e) => e.at)).size).toBe(1);
    tmp.cleanup();
  });
});

describe("pr-state memory cache", () => {
  const of = (org: string | undefined, access: () => GitAccess) =>
    Object.assign(access, { org: () => org });

  it("reads a warm cache without opening the organization's credential", async () => {
    let opened = 0;
    let asked = 0;
    setGhRunner(async () => {
      asked++;
      return ghJson({ state: "OPEN" });
    });
    const access = of("org_a", () => {
      opened++;
      return { token: "a" };
    });
    const ctx = { repo: "acme/shared" };
    await withGitAccess(access, async () => {
      await warmPrs(ctx, [7]);
      for (let i = 0; i < 3; i++) expect(peekPr(ctx, 7).state).toBe("open");
      await warmPrs(ctx, [7]);
    });
    // The runner here is a fake: only the real one opens it, to call `gh`.
    expect([asked, opened]).toEqual([1, 0]);
    // What the hub and the loops hand in does name its organization.
    expect(withGitAccess(createOrgAccounts({}).forLoop("org_a").git, gitScopeKey)).toBe(
      "org:org_a:",
    );
  });

  it.each([
    ["two organizations", "org_a", "org_b"],
    ["two migrations of none", undefined, undefined],
  ])("with no credential, %s share nothing", async (_, a, b) => {
    const [one, two] = [makeTmpDir("prs-org-a"), makeTmpDir("prs-org-b")];
    setGhRunner(async () => {
      throw new Error("no credential");
    });
    const none = () => ({ error: "no credential" });
    put(one.path, {
      "7": { at: Date.now(), info: { number: 7, state: "merged", title: "of A" } },
    });
    const read = (org: string | undefined, dir: string) =>
      withGitAccess(of(org, none.bind(null)), () => peekPr({ repo: "acme/shared", dir }, 7));
    expect(read(a, one.path).title).toBe("of A");
    expect(read(b, two.path)).toEqual({ number: 7, state: "unknown" });
    for (const t of [one, two]) t.cleanup();
  });

  it("one organization's answer is not served to another that names the same repository", async () => {
    const ctx = { repo: "acme/shared" };
    // One runner for both: setting another one empties the cache this is about.
    let up = true;
    setGhRunner(async () => {
      if (!up) throw new Error("no access");
      return ghJson({ state: "MERGED", title: "of A" });
    });
    await withGitAccess(
      of("org_a", () => ({ token: "a" })),
      () => warmPrs(ctx, [7]),
    );
    up = false;
    for (const access of [{ token: "b" }, { error: "no credential" }])
      await withGitAccess(
        of("org_b", () => access),
        async () => {
          await warmPrs(ctx, [7]);
          expect(peekPr(ctx, 7)).toEqual({ number: 7, state: "unknown" });
        },
      );
    // A's own is still there.
    expect(
      withGitAccess(
        of("org_a", () => ({ token: "a" })),
        () => peekPr(ctx, 7).title,
      ),
    ).toBe("of A");
  });
});

describe("card gates are looked up by the parsed PR number", () => {
  it.each(["#58", "https://github.com/o/r/pull/58"])(
    "a card whose pr is %s still gets its gates",
    async (raw) => {
      const tmp = makeTmpDir("gates-parsed");
      const dir = tmp.path;
      mkdirSync(dir, { recursive: true });
      writeFileSync(
        join(dir, "migration-plan.json"),
        JSON.stringify({ url: "https://shop.example/", pages: [], components: [] }),
      );
      writeFileSync(
        join(dir, "migration.json"),
        JSON.stringify({
          target: { repo: "o/r" },
          queue: [{ id: "B02a", title: "fix header", status: "done", pr: raw }],
          gates: { "58": { review: "approved", cycles: 1 } },
        }),
      );
      setGhRunner(async () => ghJson({ state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }));
      await warmCardPr(dir, "B02a");
      expect(prCtx(dir).repo).toBe("o/r");
      expect(componentCard(dir, join(dir, "out"), "B02a")?.queue?.pr?.gates).toEqual([
        { reviewer: "approved", cycles: 1 },
      ]);
      tmp.cleanup();
    },
  );
});
