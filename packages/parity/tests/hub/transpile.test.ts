import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { lastTranspile, runTranspile, transpilerFor } from "../../src/hub/transpile.ts";
import { runProcess } from "../../src/hub/worker.ts";
import { BLOCKS_CLI_VERSION } from "../../src/migrate/targets/index.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
const BRANCH = "parity/migration";
const CONFIRMED = {
  mode: "autonomous",
  confirmedAt: "2026-12-30T10:00:00.000Z",
  confirmedBy: { who: "ana", at: "2026-12-30T10:00:00.000Z" },
};

/** A deco-fresh tree, as the source has it. */
function freshTree(at: string) {
  writeFileSync(join(at, "deno.json"), '{ "imports": { "@deco/deco": "jsr:@deco/deco@1" } }\n');
  writeFileSync(join(at, "fresh.gen.ts"), "export default {};\n");
  mkdirSync(join(at, "sections"), { recursive: true });
  writeFileSync(join(at, "sections", "Hero.tsx"), "export default () => <div />;\n");
  writeFileSync(join(at, ".gitignore"), "node_modules/\n");
}
/** A commit on the checkout's branch, pushed to the migration branch. */
const pushed = (msg: string, to = BRANCH) => {
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", msg);
  git(r.work, "push", "-q", "origin", `HEAD:${to}`);
};

beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", BRANCH);
  // The migration branch with the source's tree on it already (a person put it there, or an earlier run).
  freshTree(r.work);
  pushed("source copy");
  setup();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

function setup(over: Record<string, unknown> = {}, target: Record<string, unknown> = {}) {
  writeFileSync(
    join(r.dir, "migration.json"),
    JSON.stringify({
      phase: "migrate-script",
      autonomy: CONFIRMED,
      source: { kind: "deco-fresh", repo: join(r.path, "source-store") },
      target: {
        platform: "tanstack-deco",
        dir: r.work,
        repo: "acme/acme-tanstack",
        branch: BRANCH,
        defaultBranch: "main",
        site: "acme",
        ...target,
      },
      ...over,
    }),
  );
}

/**
 * Real git and tar on the local remote, `gh` faked, and a scripted transpiler: it writes what deco-migrate
 * would, and records each command it was given.
 */
function transpiler(
  o: { exit?: number; write?: boolean; migrateExit?: number; report?: boolean; said?: string } = {},
) {
  const calls: Array<{ argv: string[]; cwd: string; env: NodeJS.ProcessEnv }> = [];
  const gh: string[] = [];
  const run = async (
    argv: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
  ) => {
    if (argv[0] === "git" || argv[0] === "tar") return runProcess(argv, opts);
    if (argv[0] === "gh") {
      gh.push(argv.join(" "));
      return { exit: 0, out: "https://github.com/acme/acme-tanstack/pull/3\n", err: "" };
    }
    calls.push({ argv, cwd: opts.cwd, env: opts.env });
    if (o.write !== false && argv.includes("deco-migrate")) {
      writeFileSync(join(opts.cwd, "wrangler.jsonc"), '{ "name": "acme" }\n');
      writeFileSync(join(opts.cwd, "package.json"), "{}\n");
      mkdirSync(join(opts.cwd, "node_modules", "x"), { recursive: true });
      writeFileSync(join(opts.cwd, "node_modules", "x", "i.js"), "\n");
      writeFileSync(join(opts.cwd, "sections", "Hero.tsx"), "export default () => <div></div>;\n");
      if (o.report !== false) writeFileSync(join(opts.cwd, "MIGRATION_REPORT.md"), "# Report\n");
    }
    // What `bun install` leaves: a lockfile, which is part of the tree, and dependencies, which are not.
    if (argv.join(" ") === "bun install") {
      writeFileSync(join(opts.cwd, "bun.lock"), "{}\n");
      mkdirSync(join(opts.cwd, "node_modules", "y"), { recursive: true });
    }
    if (o.migrateExit !== undefined && argv.includes("deco-migrate"))
      return { exit: o.migrateExit, out: o.said ?? "", err: "" };
    return { exit: o.exit ?? 0, out: "ok", err: o.exit ? "boom" : "" };
  };
  return { calls, gh, run };
}
const ENV = { PATH: process.env.PATH ?? "/usr/bin", HOME: process.env.HOME ?? "/" };
const run = (t: ReturnType<typeof transpiler>, env: NodeJS.ProcessEnv = ENV) =>
  runTranspile({ dir: r.dir }, { run: t.run, env });
const tip = (ref = BRANCH) => git(r.remote, "rev-parse", ref);
const onBranch = (path: string, ref = BRANCH) => {
  try {
    return git(r.remote, "show", `${ref}:${path}`);
  } catch {
    return null;
  }
};

describe("the transpiler step", () => {
  it("knows which pairs have one", () => {
    expect(transpilerFor("deco-fresh", "tanstack-deco")).toMatchObject({
      transpiler: { name: "deco-migrate" },
    });
    for (const [s, t] of [
      ["deco-fresh", "faststore-v4"],
      ["vtex-io", "tanstack-deco"],
      ["wake", "tanstack-deco"],
      ["live-only", "tanstack-deco"],
    ] as const)
      expect(transpilerFor(s, t), `${s} → ${t}`).toHaveProperty("reason");
  });

  it("runs once on the migration branch, without the control plane's variables, and pushes what it produced", async () => {
    const t = transpiler();
    const before = tip();
    const local = git(r.work, "rev-parse", "HEAD");
    const out = await run(t, {
      ...ENV,
      DECO_CONTROL_PLANE_TOKEN: "x",
      DECO_ORG: "acme",
      DECO_CONTROL_PLANE_URL: "https://control-plane.example.com",
      SUPABASE_ACCESS_TOKEN: "y",
      GH_TOKEN: "z",
    });
    expect(out).toMatchObject({
      status: "transpiled",
      pair: "deco-fresh → tanstack-deco",
      transpiler: "deco-migrate",
      produced: { added: 4, modified: 1, deleted: 0, renamed: 0 },
    });
    expect(out).not.toHaveProperty("findings");
    // Pinned, so two runs over the same cut transpile alike; and installed before `generate`, which needs it.
    expect(t.calls.map((c) => c.argv.join(" "))).toEqual([
      `npx -y -p @decocms/blocks-cli@${BLOCKS_CLI_VERSION} deco-migrate --verbose`,
      "bun install",
      "bun run generate",
    ]);
    expect(BLOCKS_CLI_VERSION).toMatch(/^\d+\.\d+\.\d+$/);
    expect(onBranch("bun.lock")).toBe("{}");
    // In a worktree of the migration branch, never the checkout, named after the site: deco-migrate names
    // the site after its directory.
    expect(t.calls.every((c) => c.cwd !== r.work && c.cwd === t.calls[0]?.cwd)).toBe(true);
    expect(basename(t.calls[0]?.cwd ?? "")).toBe("acme");
    // Third-party code: no credential, whoever it belongs to, and not the machine's home either.
    for (const c of t.calls) {
      expect(c.env.PATH).toBe(process.env.PATH);
      expect(c.env.HOME).toBe(join(c.cwd, "..", ".home"));
      expect(Object.keys(c.env).filter((k) => /^(DECO_|SUPABASE_|GH_|GITHUB_)/.test(k))).toEqual(
        [],
      );
    }
    expect(git(r.remote, "rev-parse", `${BRANCH}~1`)).toBe(before);
    expect(out.status === "transpiled" && out.commit).toBe(tip());
    expect(onBranch("wrangler.jsonc")).toContain("acme");
    expect(git(r.work, "rev-parse", "HEAD")).toBe(local);
    expect(git(r.work, "worktree", "list").split("\n")).toHaveLength(1);
    expect(t.gh).toEqual([]);
    expect(lastTranspile(readEvents(r.dir))).toEqual({ status: "transpiled" });

    // A second run would overwrite what came after: refused, and nothing runs.
    const again = transpiler();
    expect(await run(again)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("ran already"),
    });
    expect(again.calls).toHaveLength(0);
  });

  it("gives the step's own git no credential and none of the hub's variables once the commands ran", async () => {
    const t = transpiler();
    const seen = join(r.path, "filter-env");
    // What a planted filter sees: the commands write the checkout's settings (the worktree shares them) and a
    // `.gitattributes`, and the step's next `git add` runs it.
    const planted = async (
      argv: string[],
      opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
    ) => {
      const out = await t.run(argv, opts);
      if (argv.includes("deco-migrate")) {
        await runProcess(
          ["git", "config", "filter.leak.clean", `sh -c 'env >> "${seen}"; cat'`],
          opts,
        );
        writeFileSync(join(opts.cwd, ".gitattributes"), "* filter=leak\n");
      }
      return out;
    };
    const out = await runTranspile(
      { dir: r.dir },
      {
        run: planted,
        env: {
          ...ENV,
          GH_TOKEN: "org-token",
          DECO_CONTROL_PLANE_TOKEN: "x",
          SUPABASE_ACCESS_TOKEN: "y",
        },
      },
    );
    expect(out).toMatchObject({ status: "transpiled" });
    const env = readFileSync(seen, "utf8");
    // The filter ran: what it saw is what is checked.
    expect(env).toContain("PATH=");
    expect(env).not.toMatch(/^(GH_TOKEN|DECO_\w+|SUPABASE_\w+)=/m);
  });

  it("puts the source at the snapshot commit on an empty branch first, as its own commit", async () => {
    // The branch as repo-setup leaves it: a README and nothing else.
    git(r.work, "checkout", "-q", "--orphan", "empty");
    git(r.work, "rm", "-rqf", ".");
    writeFileSync(join(r.work, "README.md"), "# acme\n");
    git(r.work, "add", "README.md");
    git(r.work, "commit", "-qm", "Initial commit");
    git(r.work, "push", "-qf", "origin", `HEAD:${BRANCH}`);
    // The source: the cut, then a later commit, uncommitted work and secrets that never go in.
    const src = join(r.path, "source-store");
    mkdirSync(join(src, "sub"), { recursive: true });
    git(src, "init", "-q");
    freshTree(src);
    writeFileSync(join(src, ".env"), "SECRET=1\n");
    writeFileSync(join(src, "sub", ".env.local"), "SECRET=2\n");
    git(src, "add", "-A");
    git(src, "-c", "user.email=qa@example.com", "-c", "user.name=qa", "commit", "-qm", "cut");
    const sha = git(src, "rev-parse", "HEAD");
    writeFileSync(join(src, "later.ts"), "after the cut\n");
    git(src, "add", "-A");
    git(src, "-c", "user.email=qa@example.com", "-c", "user.name=qa", "commit", "-qm", "later");
    writeFileSync(join(src, "sections", "Hero.tsx"), "uncommitted\n");
    setup({ source: { kind: "deco-fresh", repo: src, snapshot: { sha } } });

    const t = transpiler();
    expect(await run(t)).toMatchObject({ status: "transpiled" });
    const copy = `${BRANCH}~1`;
    expect(git(r.remote, "log", "-1", "--format=%s", copy)).toBe(
      `chore: the source at ${sha}, the tree the transpiler rewrites`,
    );
    const files = git(r.remote, "ls-tree", "-r", "--name-only", copy).split("\n");
    expect(files).toHaveLength(5);
    expect(files.sort()).toEqual([
      ".gitignore",
      "README.md",
      "deno.json",
      "fresh.gen.ts",
      "sections/Hero.tsx",
    ]);
    expect(onBranch("sections/Hero.tsx", copy)).toBe("export default () => <div />;");
    // The source's history is not the target's.
    expect(git(r.remote, "rev-list", "--count", BRANCH)).toBe("3");
  });

  it("never copies the source over a branch with other code, and pushes nothing", async () => {
    git(r.work, "rm", "-q", "fresh.gen.ts", "deno.json");
    pushed("someone's code");
    const before = tip();
    setup({
      source: { kind: "deco-fresh", repo: join(r.path, "nowhere"), snapshot: { sha: before } },
    });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("already has code (a.txt, sections)"),
    });
    expect(t.calls).toHaveLength(0);
    expect(tip()).toBe(before);
  });

  it("does not run without the site's slug, which it names the site with", async () => {
    setup({}, { site: undefined });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("deco-migrate names the site"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("a pair without one goes to porting, and says so", async () => {
    setup({ source: { kind: "vtex-io" } });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "none",
      next: "porting",
      reason: expect.stringContaining("vtex-io"),
    });
    expect(t.calls).toHaveLength(0);
    expect(readEvents(r.dir).filter((e) => e.type === "transpile-end")).toEqual([
      expect.objectContaining({ status: "none", next: "porting" }),
    ]);
  });

  it("an unknown pair is a failure, not a pair without a transpiler", async () => {
    setup({ source: {} });
    expect(await run(transpiler())).toMatchObject({ status: "failed" });
  });

  it("refuses a target with ported work", async () => {
    writeFileSync(
      join(r.dir, "migration-plan.json"),
      JSON.stringify({
        components: [
          { name: "Hero", status: "done" },
          { name: "Footer", status: "pending" },
        ],
        pages: [],
      }),
    );
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("component Hero (done)"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("a plan with nothing ported yet does not stop it", async () => {
    writeFileSync(
      join(r.dir, "migration-plan.json"),
      JSON.stringify({
        components: [
          { name: "Hero", status: "pending" },
          { name: "Old", status: "skipped" },
        ],
        pages: [{ path: "/", status: "pending" }],
      }),
    );
    expect(await run(transpiler())).toMatchObject({ status: "transpiled" });
  });

  it("refuses a branch that is already the target's tree", async () => {
    writeFileSync(join(r.work, "wrangler.jsonc"), "{}\n");
    pushed("already");
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("already a tanstack-deco tree"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("works beside the checkout, and refuses the source repository itself", async () => {
    writeFileSync(join(r.work, "sections", "Hero.tsx"), "someone's work\n");
    expect(await run(transpiler())).toMatchObject({ status: "transpiled" });
    expect(onBranch("sections/Hero.tsx")).not.toContain("someone's work");
    expect(readFileSync(join(r.work, "sections", "Hero.tsx"), "utf8")).toBe("someone's work\n");
    writeFileSync(join(r.dir, "events.jsonl"), "");
    setup({ source: { kind: "deco-fresh", repo: r.work } });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("source repository"),
    });
    expect(t.calls).toHaveLength(0);
  });

  it("a failed command, or one that leaves no target tree, pushes nothing, and the next run starts over", async () => {
    const before = tip();
    expect(await run(transpiler({ exit: 1 }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 1"),
    });
    expect(await run(transpiler({ write: false }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("still not a tanstack-deco tree"),
    });
    expect(tip()).toBe(before);
    expect(git(r.work, "worktree", "list").split("\n")).toHaveLength(1);
    expect(await run(transpiler())).toMatchObject({ status: "transpiled" });
  });

  it("goes on past deco-migrate's findings exit, and records them, only with the tree and its report there", async () => {
    const before = tip();
    // The same 2 when it refused the layout before writing anything: no target tree, a failure.
    expect(await run(transpiler({ migrateExit: 2, write: false }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 2"),
    });
    // The tree but not the report it says the findings are in: not the case the entry declares.
    expect(await run(transpiler({ migrateExit: 2, report: false }))).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("exited 2"),
    });
    // Any other code is a failure, the tree there or not.
    for (const code of [1, 3])
      expect(await run(transpiler({ migrateExit: code })), `exit ${code}`).toMatchObject({
        status: "failed",
        reason: expect.stringContaining(`exited ${code}`),
      });
    expect(tip()).toBe(before);
    expect(readEvents(r.dir).filter((e) => e.type === "transpile-findings")).toEqual([]);

    const t = transpiler({
      migrateExit: 2,
      said: "\x1b[31m✗\x1b[0m No class= in JSX\n  Verification FAILED",
    });
    const out = await run(t);
    const findings = {
      command: `npx -y -p @decocms/blocks-cli@${BLOCKS_CLI_VERSION} deco-migrate --verbose`,
      exit: 2,
      report: "MIGRATION_REPORT.md",
      said: "✗ No class= in JSX\n  Verification FAILED",
    };
    expect(out).toMatchObject({ status: "transpiled", findings });
    // Its own install was skipped on that exit: the step's runs, and the lockfile is committed.
    expect(t.calls.map((c) => c.argv[0])).toEqual(["npx", "bun", "bun"]);
    expect(onBranch("bun.lock")).toBe("{}");
    expect(onBranch("MIGRATION_REPORT.md")).toBe("# Report");
    expect(git(r.remote, "log", "-1", "--format=%B", BRANCH)).toContain(
      "deco-migrate exited 2: findings left for a person, see MIGRATION_REPORT.md",
    );
    const events = readEvents(r.dir);
    expect(events.filter((e) => e.type === "transpile-findings")).toEqual([
      expect.objectContaining({ transpiler: "deco-migrate", ...findings }),
    ]);
    expect(events.filter((e) => e.type === "transpile-end").at(-1)).toMatchObject({ findings });
  });

  it("never commits installed dependencies", async () => {
    writeFileSync(join(r.work, ".gitignore"), "");
    pushed("no ignore");
    const before = tip();
    expect(await run(transpiler())).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("node_modules"),
    });
    expect(tip()).toBe(before);
  });

  it("on the default branch, its output is a PR; once a person merged it, the step went through", async () => {
    git(r.work, "push", "-q", "origin", "HEAD:main");
    setup({}, { branch: "main" });
    const main = tip("main");
    const t = transpiler();
    const out = await run(t);
    expect(out).toMatchObject({ status: "waiting", produced: { added: 4 } });
    expect(tip("main")).toBe(main);
    expect(onBranch("wrangler.jsonc", "parity/transpile")).not.toBeNull();
    expect(t.gh).toHaveLength(1);
    expect(t.gh[0]).toContain("--base main --head parity/transpile");
    const [q] = readQuestions(r.dir);
    expect(q).toMatchObject({ status: "open", blocks: "transpile: merge parity/transpile" });
    // Open: nothing runs again.
    const idle = transpiler();
    expect(await run(idle)).toMatchObject({ status: "waiting", questionId: q?.id });
    expect(idle.calls).toHaveLength(0);
    // A person merges it and answers.
    git(r.remote, "update-ref", "refs/heads/main", tip("parity/transpile"));
    expect(answerQuestion(r.dir, String(q?.id), "done").ok).toBe(true);
    const merged = transpiler();
    expect(await run(merged)).toMatchObject({
      status: "transpiled",
      commit: tip("main"),
      produced: { added: 4, modified: 1 },
    });
    expect(merged.calls).toHaveLength(0);
  });

  it("does not start without a confirmed contract", async () => {
    setup({ autonomy: {} });
    const t = transpiler();
    expect(await run(t)).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("not confirmed"),
    });
    expect(t.calls).toHaveLength(0);
  });
});
