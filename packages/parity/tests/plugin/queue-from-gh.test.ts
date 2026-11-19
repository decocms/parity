import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { applyOp, ghOps } from "../../../../hooks/lib/queue-ops.mjs";

const hook = resolve(__dirname, "..", "..", "..", "..", "hooks", "queue-from-gh.mjs");

describe("ghOps", () => {
  const cases: Array<[string, string, string, number[]]> = [
    [
      "merge",
      "gh pr merge 63 --squash",
      "✓ Squashed and merged pull request o/r#63 (x)\nMerged pull request o/r#63",
      [63],
    ],
    [
      "merge in a chain",
      "cd t && git pull && gh pr merge 66 --squash --delete-branch",
      "Merged pull request #66",
      [66],
    ],
    [
      "merge that did not happen",
      "gh pr merge 64 --squash",
      "X Pull request o/r#64 is not mergeable",
      [],
    ],
    [
      "auto-merge is not a merge",
      "gh pr merge 64 --auto",
      "✓ Pull request o/r#64 will be automatically merged",
      [],
    ],
    [
      "create",
      "gh pr create --title t --body 'card: B1'",
      "https://github.com/o/r/pull/80\n",
      [80],
    ],
    ["close", "gh pr close 65", "✓ Closed pull request o/r#65 (x)", [65]],
    ["output of an unrelated command", "cat log.txt", "Merged pull request #9", []],
  ];
  it("has cases (floor)", () => expect(cases.length).toBeGreaterThan(5));
  it.each(cases)("%s", (_n, cmd, out, want) => {
    expect(ghOps(cmd, out).map((o: { n: number }) => o.n)).toEqual(want);
  });
});

describe("applyOp", () => {
  const q = () => [
    { id: "A", status: "in_review", pr: "63" },
    { id: "M", status: "in_review", pr: "67,68" },
    { id: "D", status: "deferred", reason: "later", pr: "70" },
    { id: "N", status: "in_progress" },
  ];
  it("merge closes the card, several PRs need all of them", () => {
    const x = q();
    expect(applyOp(x, { op: "merge", n: 63 }, { merged: new Set([63]) })).toMatchObject({
      card: "A",
      to: "done",
    });
    expect(x[0]).toMatchObject({ status: "done", prState: "merged" });
    expect(applyOp(x, { op: "merge", n: 67 }, { merged: new Set([67]) })).toBeNull();
    expect(applyOp(x, { op: "merge", n: 68 }, { merged: new Set([67, 68]) })).toMatchObject({
      card: "M",
      to: "done",
    });
    expect(applyOp(x, { op: "merge", n: 70 }, { merged: new Set([70]) })).toBeNull();
    expect(applyOp(x, { op: "merge", n: 999 }, { merged: new Set([999]) })).toBeNull();
  });
  it("create attaches the PR to its card; close sends it back", () => {
    const x = q();
    expect(applyOp(x, { op: "create", n: 90 }, { card: "N" })).toMatchObject({
      card: "N",
      to: "in_review",
    });
    expect(x[3]).toMatchObject({ pr: "90", status: "in_review" });
    expect(applyOp(x, { op: "create", n: 91 }, {})).toBeNull();
    expect(applyOp(x, { op: "close", n: 90 }, {})).toMatchObject({ to: "todo" });
    expect(x[3]).toMatchObject({ status: "todo", note: "PR closed without merge" });
  });
});

describe("queue-from-gh hook", () => {
  function run(command: string, stdout: string) {
    const dir = mkdtempSync(join(tmpdir(), "parity-qhook-"));
    mkdirSync(join(dir, ".parity"));
    const f = join(dir, ".parity", "migration.json");
    writeFileSync(
      f,
      JSON.stringify({
        phase: "triage",
        round: 2,
        queue: [{ id: "A", status: "in_review", pr: "63" }],
      }),
    );
    writeFileSync(
      join(dir, ".parity", "inbox.jsonl"),
      `${JSON.stringify({ id: "A", text: "t" })}\n`,
    );
    execFileSync("node", [hook], {
      input: JSON.stringify({
        tool_name: "Bash",
        cwd: dir,
        agent_type: "runner",
        tool_input: { command },
        tool_response: { stdout, stderr: "" },
      }),
      cwd: dir,
    });
    const ev = (() => {
      try {
        return readFileSync(join(dir, ".parity", "events.jsonl"), "utf8")
          .split("\n")
          .filter(Boolean)
          .map((l) => JSON.parse(l));
      } catch {
        return [];
      }
    })();
    return { state: JSON.parse(readFileSync(f, "utf8")), ev };
  }
  it("a merge marks the card done and emits status + task-status", () => {
    const { state, ev } = run("cd . && gh pr merge 63 --squash", "Merged pull request o/r#63");
    expect(state.queue[0].status).toBe("done");
    expect(state.round).toBe(2);
    expect(ev.map((e) => e.type)).toEqual(["pr-merged", "status", "task-status"]);
    expect(ev[1]).toMatchObject({ by: "hook:merge", to: "done" });
  });
  it("a merge that failed changes nothing", () => {
    const { state, ev } = run("gh pr merge 63 --squash", "X not mergeable");
    expect(state.queue[0].status).toBe("in_review");
    expect(ev).toEqual([]);
  });
});
