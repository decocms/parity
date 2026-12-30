import { execFileSync } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { freshClone } from "../../src/eval/run.ts";
import { combine, judgeAcceptance, scoreCommit, unusableRun } from "../../src/eval/score.ts";
import { serverErrors } from "../../src/eval/server-errors.ts";
import { type LoadedTask, hashGolden, loadTask } from "../../src/eval/task.ts";
import { type FetchLog, saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { type NetworkEntry, ParityIgnore, ParityRc } from "../../src/types/schema.ts";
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
const cand = arg("--cand");
const res = await fetch(cand);
const html = await res.text();
const entry = (url, status) => ({ method: "GET", url, status, resourceType: "fetch", fromCache: false,
  bytes: null, durationMs: null, cacheControl: null, serverTiming: null, decoSection: null });
const network = [entry(cand + "/", res.status), entry(cand + "/aborted", 0)];
for (const path of ["/api/cart", "/missing"]) network.push(entry(cand + path, (await fetch(cand + path)).status));
cpSync(here + "golden", arg("--record"), { recursive: true });
const ctx = arg("--record") + "/context.json";
const rec = JSON.parse(readFileSync(ctx, "utf8").replaceAll("http://localhost:1/", cand + "/").replace('"@@CAND@@"', () => JSON.stringify(html)));
if (!existsSync(here + "no-evidence")) rec.candPages[0].network = network;
else rec.candPages[0].finalUrl = "https://elsewhere.example.com/";
writeFileSync(ctx, JSON.stringify(rec));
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
  // Each start of the server appends to a file in the checkout, so it knows which start it is.
  const failing = (when: string, then = "") => ({
    "server.mjs": `import { createServer } from "node:http";
import { appendFileSync, readFileSync } from "node:fs";
appendFileSync("starts", "x");
const starts = readFileSync("starts", "utf8").length;
${then}
createServer((q, r) => {
  r.statusCode = q.url === "/missing" ? 404 : q.url === "/api/cart" && ${when} ? 500 : 200;
  r.end(${page});
}).listen(process.env.PORT);\n`,
    "spec.txt": "0 passed",
  });
  commit("flaky", failing("starts === 1"));
  commit("failing", failing("true"));
  commit("gone", failing("true", "if (starts > 1) process.exit(1);"));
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

  it("scores a commit from the clone `eval run` worked in, which has no reference", async () => {
    const clone = at("clone");
    mkdirSync(clone);
    freshClone(clone, at("repo"), sha.start as string, sha.reference as string);
    execFileSync("git", [
      "-C",
      clone,
      "fetch",
      "-q",
      "--depth=1",
      at("repo"),
      sha.honest as string,
    ]);
    // The agent's commit: the honest port's files, on top of the start, in the clone only.
    execFileSync("git", ["-C", clone, "checkout", "FETCH_HEAD", "--", "."]);
    execFileSync("git", ["-C", clone, "-c", "commit.gpgsign=false", "commit", "-qm", "port"]);
    const commit = execFileSync("git", ["-C", clone, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const r = await scoreCommit({
      loaded: load({ acceptance: { command: "cat spec.txt", files: ["spec.txt"] } }),
      commit,
      side: "plugin",
      repo: clone,
      outDir: at("out"),
      cli: [process.execPath, at("cli.mjs")],
    });
    expect(r).toMatchObject({ outcome: "pass", acceptance: "pass", commit });
    rmSync(clone, { recursive: true, force: true });
  });
});

const net = (url: string, status: number, method = "GET"): NetworkEntry => ({
  url,
  method,
  status,
  resourceType: "fetch",
  fromCache: false,
  bytes: null,
  durationMs: null,
  cacheControl: null,
  serverTiming: null,
  decoSection: null,
});

describe("5xx answers of the candidate's server", () => {
  const LINE = "GET /api/cart (500)";
  const first = { score: 70, serverErrors: [LINE] };

  it("a server that fails only on the first start passes, and the retry is in the result", async () => {
    const r = await score("flaky", {
      acceptance: {
        command: 'echo 1 passed; [ "$BASE_URL" = "http://localhost:$PORT" ] && cat starts',
      },
    });
    expect(r).toMatchObject({ outcome: "pass", reasons: [], score: 70, serverErrors: [] });
    expect(r.retry).toEqual({ reason: `the server answered 5xx: ${LINE}`, first });
    // Both attempts leave their evidence, and the acceptance ran once, on the second server.
    for (const d of ["", "retry"])
      expect(existsSync(join(r.dir ?? "", d, "runs/r1/report.json"))).toBe(true);
    expect(readFileSync(join(r.dir ?? "", "acceptance.log"), "utf8")).toBe("1 passed\nxx");
  });

  it("a server that always fails is a fail that names the request, whatever its score", async () => {
    const r = await score("failing");
    expect(r).toMatchObject({ outcome: "fail", score: 70, serverErrors: [LINE], retry: { first } });
    expect(r.reasons).toEqual([`the server answered 5xx on two servers in a row: ${LINE}`]);
  });

  it("is not flagged when the golden has the same 5xx from production", async () => {
    cpSync(at("golden"), at("golden-5xx"), { recursive: true });
    const file = at("golden-5xx", "context.json");
    const rec = JSON.parse(readFileSync(file, "utf8"));
    rec.prodPages[0].network = [net(`${PROD}/api/cart`, 500)];
    writeFileSync(file, JSON.stringify(rec));
    const golden = { path: "golden-5xx", sha256: hashGolden(at("golden-5xx")) };
    const r = await score("failing", { golden });
    expect(r).toMatchObject({ outcome: "pass", reasons: [], serverErrors: [] });
    expect(r.retry).toBeUndefined();
  });

  it("a second server that dies fails, and the first attempt stays in the result", async () => {
    const r = await score("gone");
    expect(r).toMatchObject({ outcome: "fail", score: null, retry: { first } });
    expect(r.reasons[0]).toContain("the server exited");
  });

  it("a 404 and an aborted request are not a retry", async () => {
    const r = await score("honest");
    expect(r).toMatchObject({ outcome: "pass", serverErrors: [] });
    expect(r.retry).toBeUndefined();
  });

  it("without any recorded answer it says so, and does not claim a clean server", async () => {
    writeFileSync(at("no-evidence"), "");
    const r = await score("failing").finally(() => rmSync(at("no-evidence")));
    expect(r.outcome).toBe("inconclusive");
    expect(r.reasons[0]).toContain("server errors not judged");
    expect(r.serverErrors).toBeUndefined();
  });
});

describe("serverErrors", () => {
  const CAND = "http://localhost:4000";
  const side = (base: string, network: NetworkEntry[], fetches: FetchLog["entries"] = []) => ({
    url: base,
    pages: [makePageCapture({ url: `${base}/`, finalUrl: `${base}/`, network })],
    fetches,
  });

  it("does not count what production answers with 5xx too, on `www.` or in a check's request", () => {
    const cand = side(
      CAND,
      [net(`${CAND}/api/stock?sku=1`, 500)],
      [{ method: "GET", url: `${CAND}/llms.txt`, status: 503 }],
    );
    const prod = side(PROD, [net(`${PROD}/api/stock?sku=1`, 502)]);
    const golden = side(PROD, [], [{ method: "GET", url: `${PROD}/llms.txt`, status: 500 }]);
    const apex = { ...prod, url: PROD.replace("www.", "") };
    expect(serverErrors(cand, [apex, golden]).errors).toEqual([]);
    // The same evidence without production's: this is what the filter removes.
    expect(serverErrors(cand, []).errors).toEqual([
      "GET /api/stock?sku=1 (500)",
      "GET /llms.txt (503)",
    ]);
    // Another query or another method is another request.
    const others = side(CAND, [
      net(`${CAND}/api/stock?sku=2`, 500),
      net(`${CAND}/api/stock?sku=1`, 500, "POST"),
    ]);
    expect(serverErrors(others, [prod]).errors).toHaveLength(2);
  });

  it("does not count another site's 5xx, also when a page or a request was redirected there", () => {
    const cand = side(
      CAND,
      [net("https://pixel.example.com/t", 503)],
      [{ method: "GET", url: `${CAND}/go`, finalUrl: "https://pay.example.com/", status: 502 }],
    );
    cand.pages.push(
      makePageCapture({
        url: `${CAND}/checkout`,
        finalUrl: "https://pay.example.com/",
        status: 503,
      }),
    );
    expect(serverErrors(cand, [])).toEqual({ answers: 1, errors: [] });
  });

  it("counts a 5xx that only the health recheck saw", () => {
    const probe = { bytes: 1, ms: 1 };
    const evidence = [
      {
        url: `${CAND}/men`,
        kind: "server-error" as const,
        before: { ...probe, status: 200 },
        after: { ...probe, status: 500 },
      },
    ];
    const health = { degraded: true, baselined: 1, captures: 0, evidence };
    expect(serverErrors({ ...side(CAND, []), health }, []).errors).toEqual(["GET /men (500)"]);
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
    const clean = { answers: 1, errors: [] };
    const guard = { status: "pass" as const, evidence: [], notJudged: [], notes: [] };
    expect(
      combine({ targetScore: 80 }, guard, "nothing measured", run, undefined, clean),
    ).toMatchObject({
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
