import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { applyOp, confirms, ghOps, launchSync, prNumbers as hookPrNumbers, ttyConfirms } from "../../../../hooks/lib/queue-ops.mjs";
import { prNumbers } from "../../src/hub/queue.ts";
import { queueOf } from "../../src/hub/queue-overlay.ts";

const hook = resolve(__dirname, "..", "..", "..", "..", "hooks", "queue-from-gh.mjs");

describe("ghOps (candidates read from the command, never from gh's TTY-only text)", () => {
  // [name, command, output, expected "op#n[@repo]"]. Output is empty: that is what a non-TTY Bash tool gets.
  const cases: Array<[string, string, string, string[]]> = [
    ["merge, no output at all", "gh pr merge 63 --squash", "", ["merge#63"]],
    ["merge in a chain", "cd t && git pull && gh pr merge 66 --squash --delete-branch", "", ["merge#66"]],
    ["merge with --repo", "gh pr merge 70 --repo o/r --squash", "", ["merge#70@o/r"]],
    ["merge with -R and the flag first", "gh pr merge -R o/r --squash 71", "", ["merge#71@o/r"]],
    ["merge by URL", "gh pr merge https://github.com/o/r/pull/72 --squash", "", ["merge#72@o/r"]],
    ["merge with a quoted body that has digits", "gh pr merge 5 --body 'fixes 99 and 100'", "", ["merge#5"]],
    ["two merges", "gh pr merge 1 && gh pr merge 2", "", ["merge#1", "merge#2"]],
    ["merge with no number (current branch)", "gh pr merge --squash", "", []],
    ["close", "gh pr close 65", "", ["close#65"]],
    ["create reads the URL gh prints even without a TTY", "gh pr create --title t --body 'card: B1'", "https://github.com/o/r/pull/80\n", ["create#80@o/r"]],
    ["create that printed nothing", "gh pr create --title t", "", []],
    ["unrelated command", "cat log.txt", "Merged pull request #9", []],
    ["gh pr view is not an op", "gh pr view 5 --json state", "", []],
  ];
  it("has cases (floor)", () => expect(cases.length).toBeGreaterThan(8));
  it.each(cases)("%s", (_n, cmd, out, want) => {
    expect(ghOps(cmd, out).map((o: { op: string; n: number; repo?: string }) => `${o.op}#${o.n}${o.repo ? `@${o.repo}` : ""}`)).toEqual(want);
  });
});

describe("confirms (GitHub is the witness)", () => {
  it("merge needs MERGED, close needs CLOSED unmerged, create needs OPEN; no answer is null", () => {
    expect(confirms({ op: "merge" }, { state: "MERGED", mergedAt: "t" })).toBe(true);
    expect(confirms({ op: "merge" }, { state: "OPEN" })).toBe(false); // --auto, or refused
    expect(confirms({ op: "close" }, { state: "CLOSED", mergedAt: null })).toBe(true);
    expect(confirms({ op: "close" }, { state: "MERGED", mergedAt: "t" })).toBe(false);
    expect(confirms({ op: "create" }, { state: "OPEN" })).toBe(true);
    expect(confirms({ op: "merge" }, null)).toBeNull();
  });
  it("the TTY text is only the offline fallback", () => {
    expect(ttyConfirms({ op: "merge", n: 63 }, "Merged pull request o/r#63")).toBe(true);
    expect(ttyConfirms({ op: "merge", n: 64 }, "Merged pull request o/r#63")).toBe(false);
    expect(ttyConfirms({ op: "merge", n: 63 }, "")).toBe(false);
  });
});

describe("prNumbers (hook mirror) agrees with the CLI's", () => {
  const repo = "o/r";
  const table: Array<[string, string | undefined, number[]]> = [
    ["63", undefined, [63]],
    ["#63", undefined, [63]],
    ["67,68, #69", undefined, [67, 68, 69]],
    ["67 68", undefined, [67, 68]],
    ["https://github.com/o/r/pull/12", repo, [12]],
    ["https://github.com/O/R/pull/12/files", repo, [12]],
    ["https://github.com/other/repo/pull/12", repo, []],
    ["https://github.com/o/r/pull/12", undefined, []],
    ["5, https://github.com/other/repo/pull/12", repo, [5]],
    ["follow-up of 12", repo, []],
    ["PR #12 (see issue 40)", repo, []],
    ["https://example.com/a/12", repo, []],
    ["", repo, []],
    [undefined as unknown as string, repo, []],
  ];
  it("has cases (floor)", () => expect(table.length).toBeGreaterThan(10));
  it.each(table)("%s", (pr, r, want) => {
    expect(hookPrNumbers(pr, r)).toEqual(want);
    expect(prNumbers(pr, r)).toEqual(want);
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

describe("applyOp: notes and unreadable pr", () => {
  it("the closed note goes when the card merges or gets a new PR; another note stays", () => {
    const x = [
      { id: "A", status: "todo", pr: "5", note: "PR closed without merge" },
      { id: "B", status: "in_review", pr: "6", note: "owner: check mobile" },
    ];
    applyOp(x, { op: "merge", n: 5 }, { merged: new Set([5]) });
    expect(x[0]).not.toHaveProperty("note");
    applyOp(x, { op: "merge", n: 6 }, { merged: new Set([6]) });
    expect(x[1]?.note).toBe("owner: check mobile");
    const y = [{ id: "C", status: "todo", pr: "7", note: "PR closed without merge" }];
    applyOp(y, { op: "create", n: 8 }, { card: "C" });
    expect(y[0]).toMatchObject({ pr: "7,8", status: "in_review" });
    expect(y[0]).not.toHaveProperty("note");
  });
  it("a card whose pr is prose is neither merged nor overwritten", () => {
    const x = [{ id: "A", status: "todo", pr: "follow-up of 12" }];
    expect(applyOp(x, { op: "merge", n: 12 }, { merged: new Set([12]) })).toBeNull();
    expect(applyOp(x, { op: "create", n: 13 }, { card: "A" })).toBeNull();
    expect(x[0]?.pr).toBe("follow-up of 12");
  });
});

describe("queue-from-gh hook", () => {
  // `gh` is a stub on PATH: `view` answers `ghView` (or fails when null); nothing real is touched.
  function run(command: string, stdout: string, ghView: object | null = { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" }) {
    const dir = mkdtempSync(join(tmpdir(), "parity-qhook-"));
    mkdirSync(join(dir, ".parity"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin", "gh"),
      ghView ? `#!/bin/sh\necho '${JSON.stringify(ghView)}'\n` : "#!/bin/sh\nexit 1\n",
    );
    chmodSync(join(dir, "bin", "gh"), 0o755);
    const f = join(dir, ".parity", "migration.json");
    writeFileSync(
      f,
      JSON.stringify({
        phase: "triage",
        round: 2,
        target: { repo: "o/r" },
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
      env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` },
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
    // The hook writes `.parity/queue-sync.json`, never migration.json: read what the hub reads.
    const raw = JSON.parse(readFileSync(f, "utf8"));
    return { state: { ...raw, queue: queueOf(join(dir, ".parity"), raw) }, ev, dir };
  }
  it("a merge with EMPTY output (non-TTY) marks the card done once gh view confirms", () => {
    const { state, ev, dir } = run("cd . && gh pr merge 63 --squash", "");
    expect(state.queue[0].status).toBe("done");
    expect(state.round).toBe(2);
    expect(ev.map((e) => e.type)).toEqual(["pr-merged", "status", "task-status"]);
    expect(ev[1]).toMatchObject({ by: "hook:merge", to: "done" });
    // the settled state is shared with the hub and `queue sync`
    expect(JSON.parse(readFileSync(join(dir, ".parity", "pr-state.json"), "utf8")).prs["63"].info).toMatchObject({ state: "merged" });
  });
  it("a confirmed merge kicks a detached sync (it claims the lock); a close or an unconfirmed merge does not", () => {
    const lock = (r: { dir: string }) => existsSync(join(r.dir, ".parity", "queue-sync.lock"));
    expect(lock(run("gh pr merge 63 --squash", ""))).toBe(true);
    expect(lock(run("gh pr merge 63 --auto", "", { state: "OPEN", mergedAt: null }))).toBe(false);
    expect(lock(run("gh pr close 63", "", { state: "CLOSED", mergedAt: null }))).toBe(false);
  });
  it("a merge the view says did not happen (--auto, refused) changes nothing", () => {
    const { state, ev } = run("gh pr merge 63 --auto", "", { state: "OPEN", mergedAt: null });
    expect(state.queue[0].status).toBe("in_review");
    expect(ev).toEqual([]);
  });
  it("gh unreachable: no TTY text, no move; the TTY text still counts as the offline fallback", () => {
    expect(run("gh pr merge 63", "", null).state.queue[0].status).toBe("in_review");
    expect(run("gh pr merge 63", "Merged pull request o/r#63", null).state.queue[0].status).toBe("done");
  });
  it("a close confirmed CLOSED sends the card back; a PR of another repo is ignored", () => {
    expect(run("gh pr close 63", "", { state: "CLOSED", mergedAt: null }).state.queue[0]).toMatchObject({ status: "todo", note: "PR closed without merge" });
    expect(run("gh pr merge 63 --repo other/thing", "").state.queue[0].status).toBe("in_review");
  });
  it("create attaches the PR from the URL gh prints, via the card named in the command", () => {
    const { state } = run("gh pr create --title t --body 'card: A'", "https://github.com/o/r/pull/90\n", { state: "OPEN", mergedAt: null });
    expect(state.queue[0]).toMatchObject({ pr: "63,90", status: "in_review" });
  });
  it("never writes migration.json: the move lives in the overlay and survives an orchestrator rewrite", () => {
    const { dir } = run("gh pr merge 63", "");
    const f = join(dir, ".parity", "migration.json");
    expect(JSON.parse(readFileSync(f, "utf8")).queue[0].status).toBe("in_review");
    expect(JSON.parse(readFileSync(join(dir, ".parity", "queue-sync.json"), "utf8")).cards.A).toMatchObject({ status: "done" });
    // the orchestrator's whole-state write, with its stale queue
    writeFileSync(f, JSON.stringify({ phase: "fix", queue: [{ id: "A", status: "in_review", pr: "63" }] }));
    expect(queueOf(join(dir, ".parity"), JSON.parse(readFileSync(f, "utf8")))[0]).toMatchObject({ status: "done" });
  });
});

describe("launchSync (the Stop hook never waits on, or kills, the sync)", () => {
  const withFakeParity = (script: string) => {
    const bin = mkdtempSync(join(tmpdir(), "fake-parity-"));
    writeFileSync(join(bin, "parity"), `#!/bin/sh\n${script}\n`);
    chmodSync(join(bin, "parity"), 0o755);
    const old = process.env.PATH;
    process.env.PATH = `${bin}:${old}`;
    return () => { process.env.PATH = old; };
  };
  const waitFor = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };

  it("returns at once while the sync runs on, and a second launch is refused by the lock", async () => {
    const dir = mkdtempSync(join(tmpdir(), "launch-"));
    const restore = withFakeParity(`echo started >> "${dir}/runs"; sleep 2; echo done > "${dir}/finished"`);
    try {
      const t0 = Date.now();
      expect(launchSync(dir)).toBe(true);
      expect(Date.now() - t0).toBeLessThan(1000); // did not wait for the 2 s sync
      expect(existsSync(join(dir, "finished"))).toBe(false);
      expect(launchSync(dir)).toBe(false); // lock held by the live child
      await waitFor(() => existsSync(join(dir, "finished")));
      expect(readFileSync(join(dir, "runs"), "utf8")).toBe("started\n"); // one run, not two
      expect(launchSync(dir)).toBe(true); // child gone: the lock is free again
    } finally { restore(); }
  });

  it("a stale lock (old, or its pid dead) does not block", () => {
    const dir = mkdtempSync(join(tmpdir(), "launch-stale-"));
    const restore = withFakeParity("exit 0");
    try {
      writeFileSync(join(dir, "queue-sync.lock"), JSON.stringify({ pid: process.pid, start: Date.now() - 6 * 60_000 }));
      expect(launchSync(dir)).toBe(true);
      writeFileSync(join(dir, "queue-sync.lock"), JSON.stringify({ pid: 2 ** 22 + 1, start: Date.now() }));
      expect(launchSync(dir)).toBe(true);
    } finally { restore(); }
  });
});
