import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MAJOR_QUESTION,
  leftToDo,
  pageOf,
  runFrameworkUpgrade,
} from "../../src/hub/framework-upgrade.ts";
import { readiness } from "../../src/hub/readiness.ts";
import { belongs, route } from "../../src/hub/router.ts";
import { runProcess } from "../../src/hub/worker.ts";
import type { MigrationPlan } from "../../src/migrate/plan.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { git, rig } from "./dispatch.rig.ts";
import { roomyInput } from "./page-loop.rig.ts";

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

/** The branch's package.json as the built tree declares it. */
function branchDeclares(pkg: object | null) {
  if (pkg) writeFileSync(join(r.work, "package.json"), JSON.stringify(pkg));
  else git(r.work, "rm", "-q", "package.json");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "the built tree");
  git(r.work, "push", "-q", "origin", `HEAD:${BRANCH}`);
}

const PAGES = [
  { path: "/", kind: "home", status: "code", components: ["Hero"] },
  { path: "/sobre", kind: "other", status: "code", components: ["Header"] },
];
function writePlan() {
  writeFileSync(
    join(r.dir, "migration-plan.json"),
    JSON.stringify({
      url: "https://shop.example.com",
      timestamp: "2026-12-30T10:00:00.000Z",
      source: { kind: "deco-fresh", label: "Deco", dir: null, notes: [] },
      target: { name: "tanstack-deco" },
      pages: PAGES,
      components: [],
    }),
  );
}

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

describe("the page of a card", () => {
  const pages = [
    ...PAGES,
    { path: "/produtos/tenis", kind: "pdp", status: "code", components: [] },
  ] as MigrationPlan["pages"];
  it("is the page the item names, else the plan's first", () => {
    expect(pageOf("src/routes/sobre.tsx", pages)).toBe("/sobre");
    expect(pageOf("src/routes/produtos/$slug.tsx", pages)).toBe("/produtos/tenis");
    expect(pageOf("src/routes/produtos.$slug.tsx", pages)).toBe("/produtos/tenis");
    expect(pageOf("src/routes/index.tsx", pages)).toBe("/");
    expect(pageOf("/sobre/", pages)).toBe("/sobre");
    expect(pageOf("Header", pages)).toBe("/sobre");
    // The catch-all serves every page, a route the plan has not, and an action no page names: the first page.
    expect(pageOf("src/routes/$.tsx", pages)).toBe("/");
    expect(pageOf("src/routes/conta.tsx", pages)).toBe("/");
    expect(pageOf("vtex/actions/cart/addItems", pages)).toBe("/");
    expect(pageOf("Header", [])).toBeNull();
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
      route: Array<{ step: string }>;
      from: string;
      page?: string;
    }>;
    expect(queue).toHaveLength(5);
    expect(out.status === "upgraded" && out.cards).toHaveLength(5);
    // The page loop's own step names: one it does not know is handed to a person.
    expect(queue[0]?.route.map((s) => s.step)).toEqual([
      ...["porter", "reviewer", "security"],
      ...["gate", "deterministic"],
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

  it("files each card on a page of the plan, whose loop takes it, and readiness goes green once they are done", async () => {
    writePlan();
    setup({ kind: "storefront-replatform" });
    expect(await go(upgrade())).toMatchObject({ status: "upgraded" });
    const cards = () => state().queue as Array<{ id: string; page?: string; severity: string }>;
    expect(cards()).toHaveLength(5);
    expect(cards().map((c) => c.page)).toEqual(["/", "/", "/sobre", "/", "/"]);

    // The queue as the step wrote it, read by a page's own router as its loop reads it.
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({
        ...state(),
        ...{ phase: "fix", round: 0, stage: "pages" },
        source: { prodUrl: "https://shop.example.com" },
        budget: { fixRounds: 3, maxParallel: 1 },
        parity: { target: 95, preview: "https://cand.example.com" },
        conventions: { packageManager: "bun", rules: [], gates: [] },
        autonomy: { ...CONFIRMED, decisions: "delegated" },
      }),
    );
    const now = Date.parse("2026-12-30T12:00:00.000Z");
    const ids = cards().map((c) => c.id);
    const { state: s, results } = roomyInput(r.dir, "/", { now, worker: "hub" });
    const home = s.plan.pages.find((p) => p.path === "/");
    expect(
      home && s.cards.filter((c) => ids.includes(c.id as string) && belongs(c, home)),
    ).toHaveLength(4);
    const d = route(s, results);
    expect(d).toMatchObject({ do: "dispatch", agent: "porter" });
    expect(d.do === "dispatch" && d.cards.every((c) => ids.includes(c))).toBe(true);
    expect(d.deferred.map((x) => x.reason)).not.toContainEqual(
      expect.stringMatching(/no page of the plan owns it/),
    );
    const other = route(
      ...(Object.values(roomyInput(r.dir, "/sobre", { now, worker: "hub" })) as Parameters<
        typeof route
      >),
    );
    expect(other).toMatchObject({ do: "dispatch", agent: "fixer", cards: ["framework-upgrade:3"] });

    // The high cards hold readiness red, a milestone of "/" included, until they are done.
    const cardsItem = (o = {}) => readiness(r.dir, o).items.find((i) => i.id === "cards")?.status;
    expect(cards().filter((c) => c.severity === "high")).toHaveLength(2);
    expect(cardsItem()).toBe("fail");
    expect(cardsItem({ pages: ["/"] })).toBe("fail");
    const st = state();
    for (const c of st.queue) c.status = "done";
    writeFileSync(join(r.dir, "migration.json"), JSON.stringify(st));
    expect(cardsItem()).toBe("pass");
    expect(cardsItem({ pages: ["/"] })).toBe("pass");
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

  it("is skipped, with why, when the built branch declares 8, or the target is not a deco TanStack one", async () => {
    // The registry says tanstack-deco is on 8; the branch is what was built, and it is read.
    setup({ kind: "storefront-replatform" });
    branchDeclares({ dependencies: { "@decocms/blocks": "^8.4.0" } });
    const u = upgrade();
    expect(await go(u)).toMatchObject({
      status: "skipped",
      builtMajor: 8,
      reason: expect.stringMatching(/declares @decocms\/blocks 8\.x/),
    });
    expect(u.calls).toEqual([]);
    expect(state().framework).toEqual({ builtMajor: 8 });

    setup({
      kind: "storefront-replatform",
      target: { ...state().target, platform: "faststore-v4" },
    });
    expect(await go(upgrade())).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/not a deco TanStack target/),
    });
    expect(readQuestions(r.dir)).toEqual([]);
  });

  it("upgrades a new migration whose built branch declares 7, as the deco-fresh transpiler emits", async () => {
    setup({ kind: "storefront-replatform" });
    expect(await go(upgrade())).toMatchObject({ status: "upgraded" });
    expect(state().framework).toMatchObject({ builtMajor: 7, from: 7, to: 8 });
  });

  it("parks the question when the branch's major cannot be read, and does as the answer says", async () => {
    setup({ kind: "storefront-replatform" });
    branchDeclares({ dependencies: { "@decocms/blocks": "latest" } });
    const u = upgrade();
    const out = await go(u);
    expect(out).toMatchObject({ status: "waiting", questionId: expect.any(String) });
    expect(u.calls).toEqual([]);
    const [q] = readQuestions(r.dir);
    expect(q).toMatchObject({
      blocks: MAJOR_QUESTION,
      options: ["upgrade", "skip"],
      status: "open",
    });
    // Asked once: still open, the same question.
    expect(await go(upgrade())).toMatchObject({ status: "waiting", questionId: q?.id });
    expect(readQuestions(r.dir)).toHaveLength(1);

    answerQuestion(r.dir, q?.id as string, "skip");
    expect(await go(upgrade())).toMatchObject({
      status: "skipped",
      reason: expect.stringMatching(/answered "skip"/),
    });
  });
});
