import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "merge-guard.mjs");
const orphans = await import(resolve(root, "hooks", "lib", "orphans.mjs"));

const REPO = "deco-sites/acme";
const SHA = "abc123";

/** A run on branch v8 whose log has `events`, and a fake `gh` that answers `pr view` with `view`. */
/** `parity`: a fake `route check` that exits `code`, printing `out`; on 0/1 it appends a route-check event like the real one. */
function run(
  command: string,
  events: object[],
  view: object = { state: "OPEN", baseRefName: "v8", headRefOid: SHA },
  parity: { code: number; out?: object; headSha?: string | null } = { code: 2 },
) {
  const dir = mkdtempSync(join(tmpdir(), "parity-merge-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(
    join(dir, ".parity", "migration.json"),
    JSON.stringify({ phase: "framework-upgrade", target: { repo: REPO, branch: "v8" } }),
  );
  writeFileSync(join(dir, ".parity", "events.jsonl"), events.map((e) => `${JSON.stringify(e)}\n`).join(""));
  const bin = mkdtempSync(join(tmpdir(), "gh-"));
  writeFileSync(join(bin, "gh"), `#!/bin/sh\necho '${JSON.stringify(view)}'\n`);
  chmodSync(join(bin, "gh"), 0o755);
  const ev = join(dir, ".parity", "events.jsonl");
  const line = JSON.stringify({ type: "route-check", pr: "107", ...(parity.headSha === null ? {} : { headSha: parity.headSha ?? SHA }), verdict: parity.code === 0 ? "ok" : "missing" });
  writeFileSync(
    join(bin, "parity"),
    `#!/bin/sh\necho "$@" > ${join(bin, "args")}\n${parity.code < 2 ? `echo '${line}' >> ${ev}\n` : ""}echo '${JSON.stringify(parity.out ?? {})}'\nexit ${parity.code}\n`,
  );
  chmodSync(join(bin, "parity"), 0o755);
  const stdout = execFileSync("node", [script], {
    input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: dir }),
    cwd: dir,
    encoding: "utf8",
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
  });
  last = { stdout, args: existsSync(join(bin, "args")) ? readFileSync(join(bin, "args"), "utf8").trim() : "", events: readFileSync(ev, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) };
  return stdout ? JSON.parse(stdout).hookSpecificOutput.permissionDecision : undefined;
}
let last: { stdout: string; args: string; events: object[] } = { stdout: "", args: "", events: [] };
const reason = (c: string, p: { code: number; out?: object } = { code: 2 }) => {
  run(c, [], undefined, p);
  return JSON.parse(last.stdout).hookSpecificOutput.permissionDecisionReason as string;
};
const eventsOf = (c: string, p: { code: number }) => {
  run(c, [], undefined, p);
  return last.events;
};
const ok = (pr: string, verdict = "ok", headSha: string | undefined = SHA) => ({ type: "route-check", card: "C", pr, headSha, missing: [], verdict });
const M = `--repo ${REPO}`;

describe("merge guard (PreToolUse Bash)", () => {
  it("allows a plain merge of a PR whose latest route-check is ok", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [ok("107")])).toBe("allow");
    expect(run(`gh pr merge 107 --squash --repo ${REPO} --delete-branch`, [ok("107")])).toBe("allow");
  });
  it("gives no decision without a route-check, or with a failed / revoked one", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [])).toBeUndefined();
    expect(run(`gh pr merge 107 --squash ${M}`, [ok("108")])).toBeUndefined();
    expect(run(`gh pr merge 107 --squash ${M}`, [ok("107", "missing")])).toBeUndefined();
    expect(run(`gh pr merge 107 --squash ${M}`, [ok("107"), ok("107", "inconclusive")])).toBeUndefined();
  });
  it("an inconclusive route check is no decision but leaves a route-check-unenforced event", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, { code: 2, out: { verdict: "inconclusive", note: "n" } })).toBeUndefined();
    expect(last.events).toContainEqual(expect.objectContaining({ type: "route-check-unenforced", pr: 107 }));
  });
  it("gives no decision when the PR does not target the run's base branch, or is not open", () => {
    expect(run(`gh pr merge 107 ${M}`, [ok("107")], { state: "OPEN", baseRefName: "main", headRefOid: SHA })).toBeUndefined();
    expect(run(`gh pr merge 107 ${M}`, [ok("107")], { state: "MERGED", baseRefName: "v8", headRefOid: SHA })).toBeUndefined();
  });
  it("gives no decision for a chained, substituted or redirected command", () => {
    for (const c of [
      `gh pr merge 107 ${M} && rm -rf x`,
      "gh pr merge 107; echo hi",
      "gh pr merge 107 | cat",
      "gh pr merge $(echo 107)",
      "gh pr merge 107 > /tmp/x",
      "echo hi\ngh pr merge 107",
      "gh pr merge 107 --body 'x'",
    ])
      expect(run(c, [ok("107")]), c).toBeUndefined();
  });
  it("denies --admin and --auto on a real merge command only", () => {
    expect(run("gh pr merge 107 --squash --admin", [ok("107")])).toBe("deny");
    expect(run("gh pr merge 107 --squash --auto", [ok("107")])).toBe("deny");
    // a commit message, grep or echo that merely mentions the command is none of the guard's business
    expect(run(`git commit -m "docs: never gh pr merge 107 --auto"`, [ok("107")])).toBeUndefined();
    expect(run("grep -rn 'gh pr merge --admin' skills", [ok("107")])).toBeUndefined();
  });
  it("needs an explicit --repo: without it gh merges the cwd's repo, not target.repo", () => {
    expect(run("gh pr merge 107 --squash", [ok("107")])).toBe("deny");
    expect(reason("gh pr merge 107 --squash")).toContain(`gh pr merge 107 --squash --repo ${REPO}`);
  });
  it("runs the route check itself when none is recorded: ok allows and the event is written", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, { code: 0, out: { verdict: "ok", missing: [] } })).toBe("allow");
    expect(eventsOf(`gh pr merge 107 --squash ${M}`, { code: 0 })).toContainEqual(expect.objectContaining({ type: "route-check", verdict: "ok", headSha: SHA }));
  });
  it("denies with the missing steps when the route check finds some", () => {
    const p = { code: 1, out: { verdict: "missing", missing: [{ step: "reviewer" }, { step: "qa" }] } };
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, p)).toBe("deny");
    expect(reason(`gh pr merge 107 --squash ${M}`, p)).toMatch(/reviewer, qa/);
  });
  it("a stale ok is re-checked: the spawned check exits 0 with the matching head -> allow, --repo passed", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [ok("107", "ok", "old")], undefined, { code: 0 })).toBe("allow");
    expect(last.args).toContain(`--repo ${REPO}`);
  });
  it("exit 0 from the check is not enough: no or other headSha in the event -> no decision", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, { code: 0, headSha: null })).toBeUndefined();
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, { code: 0, headSha: "other" })).toBeUndefined();
  });
  it("exit 1 that is not a `missing` verdict (usage error, crash) gives no decision", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, { code: 1, out: { error: "usage" } })).toBeUndefined();
  });
  it("the suggested command for a missing --repo keeps the strategy and --delete-branch", () => {
    expect(reason("gh pr merge 107 --rebase --delete-branch")).toContain(`gh pr merge 107 --rebase --delete-branch --repo ${REPO}`);
  });
  it("gives no decision when the route check cannot judge (exit 2)", () => {
    expect(run(`gh pr merge 107 --squash ${M}`, [], undefined, { code: 2 })).toBeUndefined();
  });
  it("trusts a route-check only for the head it checked", () => {
    expect(run(`gh pr merge 107 ${M}`, [ok("107", "ok", "old")])).toBeUndefined(); // pushed since
    expect(run(`gh pr merge 107 ${M}`, [ok("107", "ok", "")])).toBeUndefined(); // no head recorded
  });
  it("gives no decision for another repo", () => {
    expect(run("gh pr merge 107 --repo other/repo", [ok("107")])).toBeUndefined();
  });
  it("ignores other commands", () => {
    expect(run("gh pr list", [ok("107")])).toBeUndefined();
  });
});

describe("phantom agents", () => {
  const start = (id: string, ageMs: number, extra = {}) => ({
    type: "agent-start",
    id,
    session: "s1",
    ts: new Date(Date.now() - ageMs).toISOString(),
    ...extra,
  });
  it("an old start with no stop, no agentId and no launch is an orphan", () => {
    const ev = [
      start("a", 600_000),
      start("fresh", 1000),
      start("stopped", 600_000),
      { type: "agent-stop", id: "stopped" },
      start("bg", 600_000),
      { type: "agent-backgrounded", id: "bg", agentId: "x" },
      start("other", 600_000, { session: "s2" }),
    ];
    expect(orphans.findOrphans(ev, "s1").map((e: { id: string }) => e.id)).toEqual(["a"]);
    expect(orphans.findOrphans([...ev, { type: "agent-orphaned", id: "a" }], "s1")).toEqual([]); // old logs
    expect(orphans.findOrphans([...ev, { type: "agent-stop", id: "a", ok: false, signal: "orphaned" }], "s1")).toEqual([]);
  });
});
