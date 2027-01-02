import { readFileSync, readdirSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * Every place under `src/` that starts `git` or `gh`, and whose identity it runs with (#909). A signed-in
 * organization's migration must reach GitHub with that organization's credential and none of the machine's
 * logins, and the only way to that is `gitChildEnv` (org-git.ts), directly or through what is built on it
 * (`remoteEnv`/`untrustedEnv` in dispatch-git.ts, a step's `deps.env`, `isolated` for the launch's clones).
 *
 * A new call fails here until it is listed: in a file of the hub, say how it gets its environment; in a
 * command a person runs on their own machine, say so. The counts are per file, so a new call in a file
 * already listed fails too.
 */
const SRC = join(import.meta.dirname, "../../src");

/** `execFile("git", …)`, `run(["gh", …])`, `sh("git", …)`: the program as the first word of a call or an argv. */
const CALL = /(?:\(|(?<![\w)\]])\[)\s*["'`](git|gh)["'`]\s*[,\]]/g;

type Where =
  /** Runs for a migration of an organization: its environment comes from the shared helper. */
  | { scope: "org"; calls: number; via: RegExp }
  /** Talks to no remote and carries no credential. */
  | { scope: "local"; calls: number; why: string }
  /** Never runs inside the signed-in hub: a person's own command, on their machine, with their login. */
  | { scope: "outside"; calls: number; why: string };

const CLI = "a CLI command a person runs on their own machine, with their own login";
const COCKPIT = "the loopback `parity cockpit`, which never takes sign-in (commands/cockpit.ts)";

const LIST: Record<string, Where> = {
  // ---- the hub, for a migration of an organization ----------------------------------------------
  "hub/dispatch-git.ts": { scope: "org", calls: 1, via: /gitChildEnv\(/ },
  "hub/deliver.ts": { scope: "org", calls: 1, via: /remoteToolsEnv\(gitChildEnv\(process\.env\)\)/ },
  "hub/pr-state.ts": { scope: "org", calls: 1, via: /env: gitChildEnv\(process\.env\)/ },
  "hub/target-repo.ts": { scope: "org", calls: 2, via: /remoteToolsEnv\(deps\.env\)/ },
  "hub/template-bootstrap.ts": { scope: "org", calls: 1, via: /env: deps\.env/ },
  "hub/workflows.ts": { scope: "org", calls: 1, via: /gitChildEnv\(process\.env\)/ },
  "hub/go-live.ts": { scope: "org", calls: 1, via: /env: deps\.env/ },
  "hub/go-live-perf.ts": { scope: "org", calls: 1, via: /env: deps\.env/ },
  // The public decocms/blocks clone and its HEAD, with no credential at all: the script it holds is third-party code.
  "hub/framework-upgrade.ts": { scope: "org", calls: 2, via: /commandEnv\(/ },
  "intake/launch.ts": { scope: "org", calls: 4, via: /isolated\(opts\.env\)/ },
  // ---- the hub, local reads ---------------------------------------------------------------------
  "hub/org-git.ts": {
    scope: "local",
    calls: 1,
    why: "reads the machine's proxy and author settings",
  },
  "hub/discovery.ts": {
    scope: "local",
    calls: 1,
    why: "the source checkout's HEAD and status, no fetch",
  },
  "hub/go-live-sources.ts": {
    scope: "local",
    calls: 1,
    why: "a diff of two commits the source checkout has",
  },
  "hub/porting-git.ts": { scope: "local", calls: 1, why: "objects written from stdin, in the clone" },
  "hub/unpublished.ts": { scope: "local", calls: 1, why: "a worktree's status" },
  "hub/container-worker.ts": { scope: "local", calls: 1, why: "a bundle of a local checkout" },
  "hub/dispatch-policy.ts": { scope: "local", calls: 1, why: "the branch a checkout is on" },
  // ---- outside the signed-in hub ----------------------------------------------------------------
  "server/cockpit-tasks.ts": { scope: "outside", calls: 10, why: COCKPIT },
  "server/cockpit-settings.ts": { scope: "outside", calls: 9, why: COCKPIT },
  "commands/capacity-strays.ts": { scope: "outside", calls: 3, why: CLI },
  "commands/capacity-worktrees.ts": { scope: "outside", calls: 4, why: CLI },
  "commands/content-freshness.ts": { scope: "outside", calls: 1, why: CLI },
  "commands/drift.ts": { scope: "outside", calls: 2, why: CLI },
  "commands/feedback.ts": { scope: "outside", calls: 1, why: CLI },
  "commands/route.ts": { scope: "outside", calls: 4, why: CLI },
  "commands/studio.ts": { scope: "outside", calls: 1, why: CLI },
  "commands/workers.ts": { scope: "outside", calls: 3, why: CLI },
  "report/qa-comment.ts": { scope: "outside", calls: 5, why: CLI },
  "eval/hub-side.ts": { scope: "outside", calls: 1, why: "the eval harness, on a clone whose remote is a folder" },
  "eval/run.ts": { scope: "outside", calls: 3, why: "the eval harness, on a fixture repository" },
  "eval/score.ts": { scope: "outside", calls: 1, why: "the eval harness, on a fixture repository" },
};

const walk = (d: string): string[] =>
  readdirSync(d).flatMap((f) => {
    const p = join(d, f);
    return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : [];
  });

describe("every git and gh the code starts", () => {
  const found = Object.fromEntries(
    walk(SRC).flatMap((f) => {
      const n = [...readFileSync(f, "utf8").matchAll(CALL)].length;
      return n ? [[relative(SRC, f), n]] : [];
    }),
  );

  it("is listed with the identity it runs with, call for call", () => {
    // The scan reads files nobody sees from here: a pattern that stopped matching would compare nothing.
    expect(Object.keys(found).length).toBeGreaterThanOrEqual(25);
    expect(Object.values(found).reduce((a, b) => a + b, 0)).toBeGreaterThanOrEqual(60);
    expect(found).toEqual(Object.fromEntries(Object.entries(LIST).map(([f, w]) => [f, w.calls])));
  });

  it("in the hub, for an organization's migration, through the shared helper", () => {
    const org = Object.entries(LIST).filter(([, w]) => w.scope === "org");
    expect(org.length).toBe(10);
    for (const [file, w] of org)
      if (w.scope === "org") expect(readFileSync(join(SRC, file), "utf8"), file).toMatch(w.via);
  });

  it("the pattern sees each way a call is written, and not a type that names the program", () => {
    const seen = (code: string) => [...code.matchAll(CALL)].length;
    expect(seen('execFileSync("git", ["-C", dir])')).toBe(1);
    expect(seen('run(["gh", ...args], o)')).toBe(1);
    expect(seen('run(\n  [\n    "gh",\n    "pr"]')).toBe(1);
    expect(seen("spawn('git', [])")).toBe(1);
    expect(seen('git: Tools["git"]; gh: Tools["gh"]')).toBe(0);
    expect(seen('if (name === "git")')).toBe(0);
  });
});
