import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { leftToDo, runFrameworkUpgrade } from "../../src/hub/framework-upgrade.ts";
import { runProcess } from "../../src/hub/worker.ts";
import { git, rig } from "./dispatch.rig.ts";

let r: ReturnType<typeof rig>;
const BRANCH = "parity/migration";
const CONFIRMED = {
  mode: "autonomous",
  confirmedAt: "2026-12-30T10:00:00.000Z",
  confirmedBy: { who: "ana", at: "2026-12-30T10:00:00.000Z" },
};
const REPORT = [
  "Done (1)",
  "  imports",
  "    src/sections/Hero.tsx: rewrote the v7 import",
  "Left to do (3)",
  "  invoke",
  "    vtex/actions/cart/addItems: a stub that rejects, in src/migration-stubs.ts",
  "  scaffold",
  "    src/routes/$.tsx: page setup from the v8 example",
  "  content",
  "    Header: a v7 app block",
].join("\n");

beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", BRANCH);
  writeFileSync(
    join(r.work, "package.json"),
    JSON.stringify({ dependencies: { "@decocms/blocks": "^7.90.2" } }),
  );
  writeFileSync(join(r.work, ".gitignore"), "node_modules/\n");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "v7 site");
  git(r.work, "push", "-q", "origin", `HEAD:${BRANCH}`);
  setup();
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

function setup(over: Record<string, unknown> = {}) {
  writeFileSync(
    join(r.dir, "migration.json"),
    JSON.stringify({
      phase: "framework-upgrade",
      kind: "framework-upgrade",
      autonomy: CONFIRMED,
      target: {
        platform: "tanstack-deco",
        dir: r.work,
        repo: "acme/acme-tanstack",
        branch: BRANCH,
        defaultBranch: "main",
      },
      ...over,
    }),
  );
}
const state = () => JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));

/** Real git on the local remote; the installs, the clone and the script scripted. */
function upgrade(o: { report?: string; version?: string } = {}) {
  const calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv; framework?: unknown }> = [];
  const run = async (
    argv: string[],
    opts: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal },
  ) => {
    if (argv[0] === "git" && argv[1] === "clone") {
      const to = argv.at(-1) as string;
      calls.push({ argv, env: opts.env });
      mkdirSync(to, { recursive: true });
      execFileSync("git", ["init", "-q", to]);
      execFileSync("git", ["-C", to, "commit", "-q", "--allow-empty", "-m", "blocks"], {
        env: {
          ...process.env,
          ...{ GIT_AUTHOR_NAME: "b", GIT_AUTHOR_EMAIL: "b@example.com" },
          ...{ GIT_COMMITTER_NAME: "b", GIT_COMMITTER_EMAIL: "b@example.com" },
        },
      });
      return { exit: 0, out: "", err: "" };
    }
    if (argv[0] === "git" || argv[0] === "gh") return runProcess(argv, opts);
    calls.push({ argv, env: opts.env, framework: state().framework });
    if (argv[1] === "add") {
      const at = join(opts.cwd, "node_modules", "@decocms", "blocks");
      mkdirSync(at, { recursive: true });
      writeFileSync(join(at, "package.json"), JSON.stringify({ version: o.version ?? "8.41.0" }));
      const pkg = JSON.parse(readFileSync(join(opts.cwd, "package.json"), "utf8"));
      pkg.dependencies["@decocms/blocks"] = "^8.4";
      pkg.dependencies["@decocms/compat-v7"] = "^8.4";
      writeFileSync(join(opts.cwd, "package.json"), JSON.stringify(pkg));
    }
    if (argv.some((a) => a.endsWith("main.ts"))) {
      writeFileSync(join(opts.cwd, "src.ts"), "export const v8 = true;\n");
      return { exit: 0, out: o.report ?? REPORT, err: "" };
    }
    return { exit: 0, out: "", err: "" };
  };
  return { calls, run };
}
const ENV = {
  PATH: process.env.PATH ?? "/usr/bin",
  HOME: process.env.HOME ?? "/",
  GH_TOKEN: "secret",
};
const go = (u: ReturnType<typeof upgrade>) =>
  runFrameworkUpgrade({ dir: r.dir }, { run: u.run, env: ENV });
const log = () => git(r.remote, "log", "--format=%s", BRANCH).split("\n");

describe("the report", () => {
  it("reads every item left to do, and nothing when its count and its items disagree", () => {
    const items = leftToDo(REPORT);
    expect(items).toHaveLength(3);
    expect(items?.[0]).toEqual({
      step: "invoke",
      subject: "vtex/actions/cart/addItems",
      message: "a stub that rejects, in src/migration-stubs.ts",
    });
    expect(leftToDo("Nothing to migrate.")).toEqual([]);
    expect(leftToDo("Done (1)\n  imports\n    a: b")).toEqual([]);
    // A count that is not what it lists, or a report it cannot read: never fewer cards than there is work.
    expect(leftToDo(REPORT.replace("Left to do (3)", "Left to do (4)"))).toBeNull();
    expect(leftToDo("Error: --vtex-invoke is required")).toBeNull();
  });
});

describe("the framework-upgrade step", () => {
  it("pins the packages, runs the script at the recorded tag without the credential, and files its report as cards", async () => {
    const u = upgrade();
    const before = log().length;
    const out = await go(u);
    expect(out).toMatchObject({
      status: "upgraded",
      scriptRef: expect.stringMatching(/^blocks-v8\.41\.0@[0-9a-f]{40}$/),
    });
    // Two commits: the packages, then the script's output, unedited, on its own.
    expect(log().slice(0, 2)).toEqual([
      expect.stringMatching(/^chore: run the v7-to-v8 migration/),
      expect.stringMatching(/^chore: the v8 packages/),
    ]);
    expect(log().length).toBe(before + 2);
    const script = u.calls.find((c) => c.argv.some((a) => a.endsWith("main.ts")));
    expect(script?.argv).toEqual(expect.arrayContaining(["--vtex-invoke", "v8"]));
    // The ref is written before the script runs, so a resume never resolves the tag again.
    expect(script?.framework).toMatchObject({ from: 7, to: 8, scriptRef: expect.any(String) });
    expect(u.calls.find((c) => c.argv[1] === "clone")?.argv).toContain("blocks-v8.41.0");
    for (const c of u.calls) expect(c.env.GH_TOKEN).toBeUndefined();
    // Three items left, plus the version check and the hosted-content switch, each named.
    const queue = state().queue as Array<{
      id: string;
      route: Array<{ agent?: string }>;
      from: string;
    }>;
    expect(queue).toHaveLength(5);
    expect(out.status === "upgraded" && out.cards).toHaveLength(5);
    expect(queue[0]?.route.map((s) => s.agent).filter(Boolean)).toEqual([
      "porter",
      "reviewer",
      "security",
    ]);
    expect(queue.every((c) => c.from === "framework-upgrade")).toBe(true);
    if (out.status === "upgraded")
      expect(out.deferred.join(" ")).toMatch(/build-green.*parity deps.*hosted/);
    expect(r.events("decision")).toHaveLength(1);
    expect(existsSync(join(r.dir, "framework-upgrade-report.md"))).toBe(true);

    // Once: a second run would overwrite what came after.
    expect(await go(upgrade())).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/ran already/),
    });
  });

  it("pushes nothing and files no card when the report cannot be counted", async () => {
    const tip = git(r.remote, "rev-parse", BRANCH);
    const out = await go(upgrade({ report: REPORT.replace("Left to do (3)", "Left to do (7)") }));
    expect(out).toMatchObject({ status: "failed", reason: expect.stringMatching(/Left to do/) });
    expect(git(r.remote, "rev-parse", BRANCH)).toBe(tip);
    expect(state().queue).toBeUndefined();
  });

  it("refuses a recorded script whose tag moved, and an installed version that is not v8", async () => {
    setup({ framework: { from: 7, to: 8, scriptRef: `blocks-v8.40.0@${"a".repeat(40)}` } });
    expect(await go(upgrade())).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/tag moved/),
    });
    setup();
    expect(await go(upgrade({ version: "8.0.0-v7" }))).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/not a v8 release/),
    });
  });

  it("is skipped, with why, for a new migration onto a target on 8 already", async () => {
    setup({ kind: "storefront-replatform" });
    const u = upgrade();
    expect(await go(u)).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/major 8 already/),
    });
    expect(u.calls).toEqual([]);
  });
});
