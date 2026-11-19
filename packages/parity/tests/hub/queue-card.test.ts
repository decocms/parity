import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { componentCard, warmCardPr } from "../../src/hub/card.ts";
import { cards } from "../../src/hub/data.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

afterEach(() => setGhRunner());

describe("queue cards open on the board", () => {
  it("a queue card that is not a plan component resolves by title or id, with its agents", () => {
    const tmp = makeTmpDir("queue-card");
    const dir = tmp.path;
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration-plan.json"), JSON.stringify({ url: "https://shop.example/", pages: [], components: [] }));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ queue: [{ id: "B01", title: "dependencies + scripts", status: "in_review", severity: "high", pr: "55", reason: "partial" }] }),
    );
    const now = Date.parse("2026-01-01T01:00:00Z");
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:30:00Z", type: "agent-start", agent: "parity:reviewer", id: "t1", card: "B01" })}\n`,
    );
    const byTitle = componentCard(dir, join(dir, "out"), "dependencies + scripts", now);
    expect(byTitle).toMatchObject({ name: "dependencies + scripts", status: "in_review", scope: "card" });
    expect(byTitle?.activeAgents).toEqual([{ agent: "parity:reviewer", since: "2026-01-01T00:30:00Z", ageMin: 30 }]);
    expect(byTitle?.queue?.pr).toMatchObject({ number: 55, state: "unknown" });
    expect(componentCard(dir, join(dir, "out"), "B01", now)?.name).toBe("dependencies + scripts");
    expect(componentCard(dir, join(dir, "out"), "nothing", now)).toBeNull();
    tmp.cleanup();
  });

  const gh = (o: Record<string, unknown>) => JSON.stringify({ title: "fix: x", url: "https://github.com/o/r/pull/58", additions: 12, deletions: 3, changedFiles: 2, statusCheckRollup: [{ conclusion: "SUCCESS" }, { conclusion: "FAILURE" }, { status: "IN_PROGRESS" }], ...o });
  const fixture = () => {
    const tmp = makeTmpDir("queue-card-pr");
    const dir = tmp.path;
    writeFileSync(join(dir, "migration-plan.json"), JSON.stringify({ url: "https://shop.example/", pages: [], components: [] }));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        target: { repo: "o/r" },
        queue: [{ id: "B02a", title: "fix header", status: "done", severity: "high", pr: "58", kind: "logic", round: 2, reason: "src/Header.tsx breaks on mobile", route: [{ step: "fix", agent: "fixer" }, { step: "review", agent: "reviewer" }] }],
        gates: { "58": { review: "approved", qa: { verdict: "identical" }, security: "skipped", cycles: 2 } },
      }),
    );
    const ev = [
      { ts: "2026-01-01T00:00:00Z", type: "card-route", card: "B02a", route: [{ step: "fix", agent: "fixer" }] },
      { ts: "2026-01-01T00:01:00Z", type: "agent-start", agent: "parity:fixer", id: "t1", card: "B02a" },
      { ts: "2026-01-01T00:11:00Z", type: "agent-stop", agent: "parity:fixer", id: "t1", card: "B02a", ok: true, durationMs: 600000, signal: "fixed the breakpoint", lastRequestTokens: 5000 },
      { ts: "2026-01-01T00:12:00Z", type: "commit", message: "fix(header): B02a mobile breakpoint (#58)", sha: "abc1234" },
      { ts: "2026-01-01T00:12:30Z", type: "commit", message: "chore: unrelated" },
      { ts: "2026-01-01T00:13:00Z", type: "route-check", card: "B02a", verdict: "ok", missing: [] },
    ];
    writeFileSync(join(dir, "events.jsonl"), `${ev.map((e) => JSON.stringify(e)).join("\n")}\n`);
    return { dir, tmp };
  };

  it.each([
    ["OPEN", false, "open"],
    ["OPEN", true, "draft"],
    ["MERGED", false, "merged"],
    ["CLOSED", false, "closed"],
  ])("a PR that gh reports %s draft=%s is %s, with gates, commits and runs joined", async (state, isDraft, want) => {
    setGhRunner(async () => gh({ state, isDraft, mergedAt: state === "MERGED" ? "2026-01-01T00:20:00Z" : null, mergeCommit: state === "MERGED" ? { oid: "deadbeef" } : null }));
    const { dir, tmp } = fixture();
    await warmCardPr(dir, "B02a");
    const c = componentCard(dir, join(dir, "out"), "B02a");
    const q = c?.queue;
    expect(q?.pr).toMatchObject({ number: 58, state: want, additions: 12, deletions: 3, files: 2, checks: { pass: 1, fail: 1, pending: 1 } });
    expect(q?.pr?.mergeSha).toBe(want === "merged" ? "deadbeef" : undefined);
    expect(q?.pr?.gates).toEqual([{ reviewer: "approved", qa: "identical", security: "skipped", cycles: 2 }]);
    expect(q?.done.commits).toEqual([{ ts: "2026-01-01T00:12:00Z", message: "fix(header): B02a mobile breakpoint (#58)", sha: "abc1234" }]);
    expect(q?.done.notes[0]).toMatchObject({ agent: "parity:fixer", note: "fixed the breakpoint" });
    expect(q?.runs).toEqual([{ agent: "parity:fixer", ts: "2026-01-01T00:01:00Z", durationMs: 600000, ok: true, lastRequestTokens: 5000 }]);
    expect(q?.route.steps).toEqual([{ step: "fix", agent: "fixer", ran: true }, { step: "review", agent: "reviewer", ran: false }]);
    expect(q?.route.check).toMatchObject({ verdict: "ok" });
    expect(q?.problem.files).toEqual(["src/Header.tsx"]);
    expect(q?.visual).toBe(false);
    expect(q).toMatchObject({ kind: "logic", severity: "high", round: 2 });
    tmp.cleanup();
  });

  it("gh failing is unknown, never a crash; CARDS carries the state once warm", async () => {
    setGhRunner(async () => {
      throw new Error("gh: not found");
    });
    const { dir, tmp } = fixture();
    await warmCardPr(dir, "B02a");
    expect(componentCard(dir, join(dir, "out"), "B02a")?.queue?.pr?.state).toBe("unknown");
    setGhRunner(async () => gh({ state: "MERGED", mergedAt: "2026-01-01T00:20:00Z" }));
    expect(cards(dir).queue[0]).toMatchObject({ prState: "unknown" }); // cold: answers at once, refresh in background
    await warmCardPr(dir, "B02a");
    expect(cards(dir).queue[0]).toMatchObject({ prState: "merged", prUrl: "https://github.com/o/r/pull/58", prAt: "2026-01-01T00:20:00Z" });
    tmp.cleanup();
  });

  it("a card carried by several PRs lists them all in the detail, each warmed", async () => {
    const asked: string[] = [];
    setGhRunner(async (args) => {
      asked.push(args[2] as string);
      return gh({ state: args[2] === "58" ? "MERGED" : "OPEN", url: `https://github.com/o/r/pull/${args[2]}` });
    });
    const tmp = makeTmpDir("queue-card-multi");
    const dir = tmp.path;
    writeFileSync(join(dir, "migration-plan.json"), JSON.stringify({ url: "https://shop.example/", pages: [], components: [] }));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ target: { repo: "o/r" }, queue: [{ id: "M1", title: "multi", status: "in_review", pr: "58, #59, https://github.com/o/r/pull/60" }] }),
    );
    await warmCardPr(dir, "M1");
    expect(asked.sort()).toEqual(["58", "59", "60"]);
    const q = componentCard(dir, join(dir, "out"), "M1")?.queue;
    expect(q?.prs.map((p) => [p.number, p.state])).toEqual([[58, "merged"], [59, "open"], [60, "open"]]);
    expect(q?.pr?.number).toBe(58);
    tmp.cleanup();
  });

  it("a plan component keeps the component layout: no queue block", () => {
    const tmp = makeTmpDir("queue-card-comp");
    const dir = tmp.path;
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ url: "https://shop.example/", target: {}, pages: [], components: [{ name: "Header", scope: "global", status: "pending" }] }),
    );
    const c = componentCard(dir, join(dir, "out"), "Header");
    expect(c?.name).toBe("Header");
    expect(c?.queue).toBeUndefined();
    tmp.cleanup();
  });
});
