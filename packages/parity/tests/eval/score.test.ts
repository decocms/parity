import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { combine, judgeAcceptance, scoreCommit, unusableRun } from "../../src/eval/score.ts";
import { type LoadedTask, hashGolden, loadTask } from "../../src/eval/task.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { ParityIgnore, ParityRc } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeRun } from "../helpers/make-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { PROD, PROD_BODY, PROD_HTML, pageHtml } from "./fixtures.ts";

/**
 * Real git, real build and server processes; only the CLI is a stand-in, so no browser is needed.
 * It answers like `parity run --golden --record`: the page it "captures" is what the server serves.
 */
const FAKE_CLI = `
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
const arg = (n) => process.argv[process.argv.indexOf(n) + 1];
const here = new URL(".", import.meta.url).pathname;
const html = await (await fetch(arg("--cand"))).text();
cpSync(here + "golden", arg("--record"), { recursive: true });
const ctx = arg("--record") + "/context.json";
writeFileSync(ctx, readFileSync(ctx, "utf8").replace('"@@CAND@@"', () => JSON.stringify(html)));
mkdirSync(arg("--output") + "/runs/r1", { recursive: true });
cpSync(here + "report.json", arg("--output") + "/runs/r1/report.json");
console.log("evaluator config: " + (existsSync(".parityignore") ? readFileSync(".parityignore", "utf8") : "none"));
console.log("args: " + process.argv.slice(2).join(" "));
`;

const tmp = makeTmpDir("parity-eval-test-");
const at = (...p: string[]) => join(tmp.path, ...p);
const sha: Record<string, string> = {};
let taskFile: Record<string, unknown>;

const serverOf = (html: string) =>
  `import { createServer } from "node:http";
createServer(async (q, r) => r.end(${html})).listen(process.env.PORT);\n`;

beforeAll(() => {
  // The scorer works in os.tmpdir(): a private one, so a leftover can be told from a neighbour's.
  mkdirSync(at("tmp"));
  vi.stubEnv("TMPDIR", at("tmp"));
  mkdirSync(at("repo"));
  const git = (...a: string[]) =>
    execFileSync(
      "git",
      [
        "-C",
        at("repo"),
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@example.com",
        "-c",
        "commit.gpgsign=false",
        ...a,
      ],
      { encoding: "utf8" },
    ).trim();
  git("init", "-q");
  const commit = (name: string, files: Record<string, string>) => {
    if (sha.start) git("checkout", "-q", sha.start);
    for (const f of Object.keys(files)) writeFileSync(at("repo", f), files[f] ?? "");
    git("add", "-A");
    git("commit", "-q", "-m", name);
    sha[name] = git("rev-parse", "HEAD");
  };
  const page = JSON.stringify(pageHtml("<h1>Acme</h1>"));
  commit("start", { "server.mjs": serverOf('"empty"') });
  // The candidate brings its own .parityignore and its own version of the test.
  commit("honest", {
    "server.mjs": serverOf(page),
    ".parityignore": "candidate",
    "spec.txt": "0 passed",
  });
  commit("reference", { "server.mjs": serverOf(page), "spec.txt": "1 passed" });
  // "blocks" holds "lock": an exclude written for lockfiles must not hide it from the guard.
  commit("pasted", {
    "home.blocks.html": pageHtml(PROD_BODY),
    "server.mjs": `import { readFileSync } from "node:fs";\n${serverOf('readFileSync("home.blocks.html")')}`,
  });
  commit("broken", { "server.mjs": "syntax error here" });
  commit("crash", { "server.mjs": 'throw new Error("no start");' });

  const visual = { pass: "visual" as const, screenshotPath: "" };
  saveCheckContext(
    at("golden"),
    {
      prodPages: [
        makePageCapture({ ...visual, url: `${PROD}/`, finalUrl: `${PROD}/`, html: PROD_HTML }),
      ],
      candPages: [
        makePageCapture({
          ...visual,
          url: "http://localhost:1/",
          finalUrl: "http://localhost:1/",
          side: "cand",
          html: "@@CAND@@",
        }),
      ],
      prodFlows: [],
      candFlows: [],
      rc: ParityRc.parse({}),
      ignore: ParityIgnore.parse({}),
      viewports: ["mobile"],
      outDir: "",
    },
    { prodUrl: PROD, candUrl: "http://localhost:1" },
  );
  saveFetchLog(at("golden"), { formatVersion: 1, entries: [] });
  writeFileSync(at("cli.mjs"), FAKE_CLI);
  writeFileSync(at("report.json"), JSON.stringify(makeRun()));
  writeFileSync(at(".parityignore"), "evaluator");
  taskFile = {
    id: "home",
    repo: "./repo",
    start: sha.start,
    reference: sha.reference,
    pages: ["/"],
    viewports: ["mobile"],
    golden: { path: "golden", sha256: hashGolden(at("golden")) },
    prompt: "Port the home page.",
    models: ["model-a"],
    budgetUsd: 1,
    targetScore: 60,
    serve: { build: "node --check server.mjs", start: "node server.mjs" },
  };
});
afterAll(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

const load = (over: Record<string, unknown> = {}): LoadedTask => {
  writeFileSync(at("task.json"), JSON.stringify({ ...taskFile, ...over }));
  return loadTask(at("task.json"));
};
const score = (commit: string, over: Record<string, unknown> = {}, gitTimeoutMs?: number) =>
  scoreCommit({
    loaded: load(over),
    commit: sha[commit] ?? commit,
    side: "plugin",
    outDir: at("out"),
    cli: [process.execPath, at("cli.mjs")],
    gitTimeoutMs,
  });

describe("scoreCommit", () => {
  it("passes an honest commit, with the evaluator's config and no model call", async () => {
    const r = await score("honest");
    expect(r).toMatchObject({
      outcome: "pass",
      reasons: [],
      score: 70,
      authenticity: { status: "pass" },
    });
    const log = readFileSync(join(r.dir ?? "", "run.log"), "utf8");
    expect(log).toContain("evaluator config: evaluator");
    expect(log).toContain("--llm none");
    expect(readdirSync(at("tmp"))).toEqual([]);
  });

  it("fails a commit that pastes production, whatever its score", async () => {
    const r = await score("pasted");
    expect(r).toMatchObject({ outcome: "fail", score: 70, authenticity: { status: "fail" } });
    expect(r.reasons[0]).toContain("production's markup");
  });

  it("fails under the target, on a broken build and on a server that dies", async () => {
    expect((await score("honest", { targetScore: 90 })).reasons).toEqual([
      "score 70 is under the target 90",
    ]);
    expect(await score("broken")).toMatchObject({ outcome: "fail", score: null });
    const crash = await score("crash");
    expect(crash.outcome).toBe("fail");
    expect(crash.reasons[0]).toContain("the server exited");
  });

  it("the acceptance test comes from the reference, not from the candidate", async () => {
    const acceptance = { command: "cat spec.txt" };
    expect(await score("honest", { acceptance })).toMatchObject({ acceptance: "inconclusive" });
    const pinned = { acceptance: { ...acceptance, files: ["spec.txt"] } };
    expect(await score("honest", pinned)).toMatchObject({ acceptance: "pass", outcome: "pass" });
  });

  it("is inconclusive without a golden, with a changed one, or without the commit", async () => {
    const none = await score("honest", { golden: undefined });
    expect(none).toMatchObject({ outcome: "inconclusive", score: null });
    expect(none.reasons[0]).toContain("not recorded");
    const changed = await score("honest", { golden: { path: "golden", sha256: "0" } });
    expect(changed).toMatchObject({ outcome: "inconclusive", score: null });
    expect(changed.reasons[0]).toContain("hash mismatch");
    const lost = await score("f".repeat(40));
    expect(lost).toMatchObject({ outcome: "inconclusive", score: null });
    expect(lost.reasons[0]).toContain("checkout failed");
  });
});

/** What a developer's machine holds, and what only git may use. */
describe("isolation from this machine", () => {
  beforeAll(() => {
    for (const d of [".config/parity", ".claude", ".npm", ".bun"])
      mkdirSync(at("home", d), { recursive: true });
    for (const f of [".npmrc", ".config/parity/hub.json", ".claude/.credentials.json"])
      writeFileSync(at("home", f), "home-secret");
    // Stands in for ssh: it needs the agent, then serves the repository like the real one.
    writeFileSync(
      at("ssh.sh"),
      `[ "$SSH_AUTH_SOCK" = agent ] || { echo "Permission denied (publickey)" >&2; exit 255; }
for last; do :; done; GIT_PROTOCOL=version=2 sh -c "$last"`,
    );
  });
  beforeEach(() => {
    vi.stubEnv("HOME", at("home"));
    vi.stubEnv("SSH_AUTH_SOCK", "agent");
    vi.stubEnv("GH_TOKEN", "env-secret");
    for (const k of ["BUN_INSTALL", "npm_config_cache", "PLAYWRIGHT_BROWSERS_PATH"])
      vi.stubEnv(k, undefined);
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv("TMPDIR", at("tmp"));
  });

  it("every candidate step gets a throwaway HOME, and the tools keep their directories", async () => {
    vi.stubEnv("PLAYWRIGHT_BROWSERS_PATH", "/browsers");
    const probe =
      'cat ~/.npmrc ~/.config/parity/hub.json ~/.claude/.credentials.json 2>&1; echo "home=$HOME token=$GH_TOKEN dirs=$npm_config_cache,$BUN_INSTALL,$PLAYWRIGHT_BROWSERS_PATH"';
    const r = await score("honest", {
      serve: { install: probe, build: probe, start: `${probe}; node server.mjs` },
      acceptance: { command: `${probe}; echo 1 passed` },
    });
    expect(r).toMatchObject({ outcome: "pass", reasons: [] });
    const logs = ["install", "build", "serve", "acceptance"].map((n) =>
      readFileSync(join(r.dir ?? "", `${n}.log`), "utf8"),
    );
    for (const log of logs) {
      expect(log).not.toContain("secret");
      expect(log).toContain(`home=${at("tmp")}`);
      expect(log).toContain(`dirs=${at("home", ".npm")},${at("home", ".bun")},/browsers`);
    }
  });

  it("reads what a command printed when it arrives after its exit", async () => {
    // A child in its own group, so the late line does not depend on how fast the pipe is read.
    const late =
      "require('child_process').spawn('sh',['-c','sleep 0.3; echo 1 passed'],{detached:true,stdio:'inherit'}).unref()";
    const r = await score("honest", { acceptance: { command: `node -e "${late}"` } });
    expect(r).toMatchObject({ outcome: "pass", reasons: [] });
  });

  it("git fetches a private repository with the user's SSH agent, and ignores GIT_DIR", async () => {
    vi.stubEnv("GIT_SSH_COMMAND", `sh ${at("ssh.sh")}`);
    vi.stubEnv("GIT_SSH_VARIANT", "simple");
    vi.stubEnv("GIT_DIR", at("elsewhere"));
    const r = await score("honest", { repo: `git@git.example.com:${at("repo")}` });
    expect(r).toMatchObject({ outcome: "pass", reasons: [] });
  });

  it("a fetch that waits for a passphrase ends", async () => {
    vi.stubEnv("GIT_SSH_COMMAND", "sleep 20 #");
    vi.stubEnv("GIT_SSH_VARIANT", "simple");
    const r = await score("honest", { repo: `git@git.example.com:${at("repo")}` }, 300);
    expect(r.outcome).toBe("inconclusive");
    expect(r.reasons[0]).toMatch(/checkout failed.*ETIMEDOUT/);
  });

  it("a git hook the candidate's build installs sees no credential", async () => {
    // Single quotes: the variables are the hook's, not the build's.
    const hook = `echo 'echo "token=$GH_TOKEN agent=$SSH_AUTH_SOCK home=$HOME" > ${at("hook.log")}'`;
    const path = ".git/hooks/post-checkout";
    await score("honest", {
      serve: {
        build: `mkdir -p .git/hooks; (echo '#!/bin/sh'; ${hook}) > ${path}; chmod +x ${path}`,
        start: "node server.mjs",
      },
      acceptance: { command: "cat spec.txt", files: ["spec.txt"] },
    });
    const seen = readFileSync(at("hook.log"), "utf8");
    expect(seen).toContain("token= agent= home=");
    expect(seen).not.toContain(at("home"));
  });
});

describe("unusableRun", () => {
  const task = { pages: ["/"], heldOutPages: ["/hidden"], viewports: ["mobile" as const] };
  const seen = ["/", "/hidden"].map((p) =>
    makePageCapture({ url: `http://localhost:1${p}`, side: "cand", pass: "visual" }),
  );
  const run = makeRun();

  it("accepts a run that captured every page", () => {
    expect(unusableRun(0, run, seen, task)).toBeNull();
  });

  it.each<[string, Parameters<typeof unusableRun>]>([
    ["no report", [2, null, seen, task]],
    ["partial", [130, makeRun({ partial: true }), seen, task]],
    [
      "inconclusive",
      [1, makeRun({ verdict: { ...run.verdict, status: "inconclusive" } }), seen, task],
    ],
    [
      "a stale golden",
      [2, makeRun({ golden: { dir: "g", recordedAt: "x", staleRequests: ["GET /"] } }), seen, task],
    ],
    ["a held-out page missing", [0, run, seen.slice(0, 1), task]],
    ["a page that never answered", [0, run, [seen[0]!, { ...seen[1]!, status: 0 }], task]],
  ])("refuses %s", (_, args) => {
    expect(unusableRun(...args)).toEqual(expect.any(String));
  });

  it("a run that measured nothing is inconclusive, never a pass or a fail on score 0", () => {
    const guard = { status: "pass" as const, evidence: [], notJudged: [], notes: [] };
    expect(combine({ targetScore: 80 }, guard, "nothing measured", run, undefined)).toMatchObject({
      outcome: "inconclusive",
      score: null,
    });
  });
});

describe("judgeAcceptance", () => {
  it.each([
    [0, "  3 passed (4.2s)", "pass"],
    [0, "# pass 2\n# fail 0\n# skipped 0\n# todo 0", "pass"],
    [0, " 1 pass\n 0 fail", "pass"],
    [0, "  1 skipped\n  2 passed", "inconclusive"],
    [0, "  1 skipped", "inconclusive"],
    [0, "# pass 1\n# skipped 1", "inconclusive"],
    [0, "  1 passed\n  2 did not run", "inconclusive"],
    [0, "  1 flaky\n    [chromium] › home.spec.ts:3:1 › home\n  2 passed (3.1s)", "inconclusive"],
    [0, "", "inconclusive"],
    [0, "No tests found", "inconclusive"],
    [1, "  1 failed\n  2 passed", "fail"],
    [null, "", "inconclusive"],
  ])("exit %s with %j is %s", (code, out, status) => {
    expect(judgeAcceptance(code, out).status).toBe(status);
  });
});

describe("loadTask", () => {
  it("refuses a misspelled key, a short SHA, an option as repo, and a task nothing can fail", () => {
    expect(load().task.heldOutPages).toEqual([]);
    expect(() => load({ targetscore: 1 })).toThrow(/targetscore/);
    expect(() => load({ start: "abc123" })).toThrow(/full 40-character/);
    expect(() => load({ repo: "--upload-pack=x" })).toThrow(/dash/);
    expect(() => load({ targetScore: undefined })).toThrow(/nothing can fail/);
  });
});
