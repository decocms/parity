import { execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { applyOp, confirms, ghOps, launchSync, LOCK_STALE_MS, syncDue, prNumbers as hookPrNumbers, ttyConfirms } from "../../../../hooks/lib/queue-ops.mjs";
import { prNumbers } from "../../src/hub/queue.ts";
import { launchQueueSync, LOCK_STALE_MS as TS_LOCK_STALE_MS } from "../../src/hub/queue-sync-launch.ts";
import { syncDue as tsSyncDue } from "../../src/hub/pr-state.ts";
import { queueOf } from "../../src/hub/queue-overlay.ts";
import { reapSync, stubParity } from "../helpers/stub-parity.ts";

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
    ["quoted -R is seen", 'gh pr merge 5 -R "acme/other" --squash', "", ["merge#5@acme/other"]],
    ["--repo=value", "gh pr merge 5 --repo=acme/other", "", ["merge#5@acme/other"]],
    ["quoted PR URL", "gh pr merge 'https://github.com/o/r/pull/9' --squash", "", ["merge#9@o/r"]],
    ["a number as a flag value is not the PR", "gh pr merge --subject 12 7", "", ["merge#7"]],
    ["an apostrophe in a heredoc does not swallow the next command", "gh pr create --body-file - <<'EOF'\ndon't\nEOF\ngh pr merge 9", "https://github.com/o/r/pull/80\n", ["merge#9", "create#80@o/r"]],
    ["two creates: each takes its own URL, in order", "gh pr create --title a; gh pr create --title b", "https://github.com/o/r/pull/80\nhttps://github.com/o/r/pull/81\n", ["create#80@o/r", "create#81@o/r"]],
    ["two creates, one URL: ambiguous, skipped", "gh pr create --title a; gh pr create --title b", "https://github.com/o/r/pull/80\n", []],
    ["one create next to a printed foreign URL: ambiguous, skipped", "gh pr create --title a && gh pr view 3 --json url", "https://github.com/o/r/pull/80\nhttps://github.com/o/r/pull/3\n", []],
    ["create with --repo that disagrees with the URL", "gh pr create --repo acme/x", "https://github.com/o/r/pull/80\n", []],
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
  function run(command: string, stdout: string, ghView: object | null = { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" }, parityScript?: string, target: object = { repo: "o/r" }) {
    const dir = mkdtempSync(join(tmpdir(), "parity-qhook-"));
    mkdirSync(join(dir, ".parity"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(
      join(dir, "bin", "gh"),
      ghView ? `#!/bin/sh\necho '${JSON.stringify(ghView)}'\n` : "#!/bin/sh\nexit 1\n",
    );
    chmodSync(join(dir, "bin", "gh"), 0o755);
    stubParity(join(dir, "bin"), parityScript);
    const f = join(dir, ".parity", "migration.json");
    writeFileSync(
      f,
      JSON.stringify({
        phase: "triage",
        round: 2,
        target,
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
  it("the sync is launched AFTER the hook's own overlay change and events, so the card moves once", async () => {
    // The stub sync records what it finds when it starts ($4 is `--dir`'s value). `seen-events` is the barrier the
    // test waits on, so it appears whole: a bare `> seen-events` creates it empty before grep writes, and a loaded
    // run read that empty file (#809).
    const { dir } = run("gh pr merge 63 --squash", "", undefined, `cp "$4/queue-sync.json" "$4/seen.json" 2>/dev/null || echo none > "$4/seen.json"; grep -cE '"type": ?"status"' "$4/events.jsonl" > "$4/seen-events.tmp"; mv "$4/seen-events.tmp" "$4/seen-events"`);
    const seen = join(dir, ".parity", "seen.json");
    for (let i = 0; i < 100 && !existsSync(join(dir, ".parity", "seen-events")); i++) await new Promise((r) => setTimeout(r, 50));
    expect(JSON.parse(readFileSync(seen, "utf8")).cards.A).toMatchObject({ status: "done" });
    expect(readFileSync(join(dir, ".parity", "seen-events"), "utf8").trim()).toBe("1");
    reapSync(join(dir, ".parity"));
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
  it("with no target.repo, a merge naming another repo is ignored; one naming none still counts", () => {
    const merged = { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" };
    expect(run('gh pr merge 63 -R "acme/other"', "", merged, undefined, {}).state.queue[0].status).toBe("in_review");
    expect(run("gh pr merge 63", "", merged, undefined, {}).state.queue[0].status).toBe("done");
  });
  it("the cached settled entry is `partial` so the hub refetches the full fields once", () => {
    const { dir } = run("gh pr merge 63 --squash", "");
    expect(JSON.parse(readFileSync(join(dir, ".parity", "pr-state.json"), "utf8")).prs["63"].info).toMatchObject({ state: "merged", partial: true });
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
  const dirs: string[] = [];
  const restores: Array<() => void> = [];
  const mk = (p: string) => { const d = mkdtempSync(join(tmpdir(), p)); dirs.push(d); return d; };
  const withFakeParity = (script: string) => {
    const bin = mk("fake-parity-");
    stubParity(bin, script);
    const old = process.env.PATH;
    process.env.PATH = `${bin}:${old}`;
    restores.push(() => { process.env.PATH = old; });
  };
  // Every detached child a test started is killed here, not left to run out its `sleep`.
  afterEach(() => { for (const d of dirs.splice(0)) reapSync(d); for (const r of restores.splice(0)) r(); });
  const waitFor = async (f: () => boolean) => { for (let i = 0; i < 100 && !f(); i++) await new Promise((r) => setTimeout(r, 50)); };
  const lockOf = (dir: string) => JSON.parse(readFileSync(join(dir, "queue-sync.lock"), "utf8"));

  it("returns at once while the sync runs on, and a second launch is refused by the lock", async () => {
    const dir = mk("launch-");
    withFakeParity(`echo started >> "${dir}/runs"; sleep 30`);
    const t0 = Date.now();
    expect(launchSync(dir)).toBe(true);
    expect(Date.now() - t0).toBeLessThan(1000); // did not wait for the sync
    expect(launchSync(dir)).toBe(false); // lock held by the live child
    await waitFor(() => existsSync(join(dir, "runs")));
    expect(readFileSync(join(dir, "runs"), "utf8")).toBe("started\n"); // one run, not two
  });

  it("the lock names the sync (not the hook) and the sync is told its token, so it can release it", async () => {
    const dir = mk("launch-token-");
    withFakeParity(`echo "$PARITY_QUEUE_SYNC_TOKEN" > "${dir}/token"; sleep 30`);
    expect(launchSync(dir)).toBe(true);
    await waitFor(() => existsSync(join(dir, "token")) && readFileSync(join(dir, "token"), "utf8").trim() !== "");
    const l = lockOf(dir);
    expect(l.pid).not.toBe(process.pid);
    expect(l.token).toBe(readFileSync(join(dir, "token"), "utf8").trim());
  });

  it("no `parity` on PATH: false at once and no lock left behind (spawn only fails asynchronously)", () => {
    const dir = mk("launch-missing-");
    const old = process.env.PATH;
    process.env.PATH = mk("empty-path-");
    try {
      expect(launchSync(dir)).toBe(false);
    } finally { process.env.PATH = old; }
    expect(existsSync(join(dir, "queue-sync.lock"))).toBe(false);
  });

  it("a stale lock (old, its pid dead, or a reused pid with another start time) does not block", () => {
    const dir = mk("launch-stale-");
    withFakeParity("exit 0");
    const put = (l: object) => writeFileSync(join(dir, "queue-sync.lock"), JSON.stringify(l));
    put({ pid: process.pid, start: Date.now() - LOCK_STALE_MS - 1000 });
    expect(launchSync(dir)).toBe(true);
    put({ pid: 2 ** 22 + 1, start: Date.now() });
    expect(launchSync(dir)).toBe(true);
    // our own pid is alive, but this lock was written by an earlier process that had it
    put({ pid: process.pid, start: Date.now(), pst: "Thu Jan  1 00:00:00 1970" });
    expect(launchSync(dir)).toBe(true);
  });

  it("the hook's stale-lock age is the one the CLI launcher uses", () => {
    expect(LOCK_STALE_MS).toBe(TS_LOCK_STALE_MS);
  });

  it("two hooks that find the same stale lock never both claim it", async () => {
    const dir = mk("launch-race-");
    const lock = join(dir, "queue-sync.lock");
    const mod = pathToFileURL(resolve(__dirname, "..", "..", "..", "..", "hooks", "lib", "queue-ops.mjs")).href;
    // Each claimant holds on until every one of them has answered, so a live holder is what the others meet.
    // A fixed 700 ms hold let a winner exit before a claimant starved by a loaded machine even started, and
    // that claimant then rightly took over a dead holder's lock: two "won" with no bug (#815).
    const src = `import { claimLock } from ${JSON.stringify(mod)};
      const won = claimLock(${JSON.stringify(lock)}, 60000, { pid: process.pid, start: Date.now(), pst: "", token: String(process.pid) });
      console.log(won ? "won" : "lost"); process.stdin.resume(); process.stdin.on("end", () => process.exit(0));`;
    for (let round = 0; round < 5; round++) {
      writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 1, start: Date.now() - 1 })); // dead holder
      const kids = Array.from({ length: 8 }, () => spawn("node", ["--input-type=module", "-e", src], { stdio: ["pipe", "pipe", "ignore"] }));
      const outs = await Promise.all(
        kids.map((c) => new Promise<string>((done) => {
          let out = "";
          c.stdout.on("data", (d) => {
            out += d;
            if (out.includes("\n")) done(out.trim());
          });
          c.on("close", () => done(out.trim()));
        })),
      );
      await Promise.all(kids.map((c) => new Promise((r) => { c.on("close", r); c.stdin.end(); })));
      expect(outs.filter((o) => o === "won")).toHaveLength(1);
    }
  });

  it("writers of queue-sync.json from several processes never lose an update", async () => {
    const dir = mk("write-lock-");
    const mod = pathToFileURL(resolve(__dirname, "..", "..", "..", "..", "hooks", "lib", "queue-ops.mjs")).href;
    const src = (i: number) => `import { patchOverlay } from ${JSON.stringify(mod)};
      for (let k = 0; k < 15; k++) patchOverlay(${JSON.stringify(dir)}, { ["C${i}-" + k]: { status: "done" } });`;
    await Promise.all(
      Array.from({ length: 6 }, (_, i) => new Promise<void>((done) => spawn("node", ["--input-type=module", "-e", src(i)], { stdio: "ignore" }).on("close", () => done()))),
    );
    const cards = JSON.parse(readFileSync(join(dir, "queue-sync.json"), "utf8")).cards;
    expect(Object.keys(cards)).toHaveLength(6 * 15);
  }, 30_000);
});

describe("queue-sync-stop hook: drift is judged against a sync that ran after the merge", () => {
  const stopHook = resolve(__dirname, "..", "..", "..", "..", "hooks", "queue-sync-stop.mjs");
  const setup = (syncedAt: number | null) => {
    const dir = mkdtempSync(join(tmpdir(), "stop-drift-"));
    mkdirSync(join(dir, ".parity"));
    mkdirSync(join(dir, "bin"));
    stubParity(join(dir, "bin"));
    const p = join(dir, ".parity");
    writeFileSync(join(p, "migration.json"), JSON.stringify({ phase: "fix", target: { repo: "o/r" }, queue: [{ id: "A", status: "in_review", pr: "63" }] }));
    writeFileSync(join(p, "events.jsonl"), `${JSON.stringify({ ts: new Date().toISOString(), type: "pr-merged", pr: 63 })}\n`);
    if (syncedAt !== null) writeFileSync(join(p, "pr-state.json"), JSON.stringify({ syncedAt }));
    execFileSync("node", [stopHook], { input: JSON.stringify({ cwd: dir }), cwd: dir, env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}` } });
    reapSync(p);
    return readFileSync(join(p, "events.jsonl"), "utf8").split("\n").filter((l) => l.includes("queue-drift")).length;
  };
  it("a sync just launched (none finished since the merge) is not drift", () => {
    expect(setup(null)).toBe(0);
    expect(setup(Date.now() - 5 * 60_000)).toBe(0);
  });
  it("a sync that finished after the merge and left the card open is", () => {
    expect(setup(Date.now() + 1000)).toBe(1);
  });
});

describe("the hook's launcher and the CLI's are one protocol", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const d of dirs.splice(0)) reapSync(d); });
  const fresh = () => { const d = mkdtempSync(join(tmpdir(), "pinned-")); dirs.push(d); return d; };
  const fake = () => { const b = fresh(); stubParity(b, "sleep 30"); return join(b, "parity"); };

  it("both write a lock of the same shape, naming the sync, and read the same stale window", () => {
    const shape = (launch: (dir: string, bin: string) => boolean) => {
      const dir = fresh();
      expect(launch(dir, fake())).toBe(true);
      const l = JSON.parse(readFileSync(join(dir, "queue-sync.lock"), "utf8"));
      expect(l.pid).not.toBe(process.pid);
      expect(typeof l.token).toBe("string");
      const keys = Object.keys(l).sort();
      // a lock the OTHER side wrote, aged just past / just inside the shared window
      for (const [age, takes] of [[LOCK_STALE_MS + 1000, true], [LOCK_STALE_MS - 5000, false]] as const) {
        const d = fresh();
        writeFileSync(join(d, "queue-sync.lock"), JSON.stringify({ pid: process.pid, start: Date.now() - age }));
        expect(launch(d, fake())).toBe(takes);
      }
      return keys;
    };
    expect(shape((d, b) => launchSync(d, b))).toEqual(shape((d, b) => launchQueueSync(d, b)));
  });

  it("each refuses a lock the other holds and takes the one the other left dead", () => {
    const dir = fresh();
    expect(launchQueueSync(dir, fake())).toBe(true);
    expect(launchSync(dir, fake())).toBe(false);
    writeFileSync(join(dir, "queue-sync.lock"), JSON.stringify({ pid: 2 ** 22 + 1, start: Date.now() }));
    expect(launchSync(dir, fake())).toBe(true);
    expect(launchQueueSync(dir, fake())).toBe(false);
  });

  it("syncDue answers alike on both sides for every streak", () => {
    const E = 5 * 60_000;
    const now = Date.now();
    const cases = [
      {}, { syncedAt: now - E }, { syncedAt: now - E + 5000 },
      ...[1, 2, 5].flatMap((streak) => [14, 15, 59, 60, 61].map((m) => ({ syncedAt: now - 99 * 60_000, syncFail: { exit: 2, at: now - m * 60_000, streak } }))),
    ];
    expect(cases.length).toBeGreaterThan(10);
    for (const c of cases) {
      const dir = fresh();
      writeFileSync(join(dir, "pr-state.json"), JSON.stringify(c));
      expect(syncDue(dir, E, now)).toBe(tsSyncDue(c, now, E));
    }
  });
});
