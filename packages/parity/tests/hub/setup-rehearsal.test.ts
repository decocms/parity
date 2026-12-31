/**
 * The setup half of a first migration into a new repository, rehearsed with the real code (#908): the form's intake
 * for a VTEX IO store seen only from outside (`outside.rig.ts`, `acme`) into `faststore-deco-file`, a new private
 * repository the hub creates, the hub merging by itself, the default first milestone. From the launch to the first
 * porting slice, every setup step is the one the hub binds (`run-steps.ts`), with git for real on a local bare
 * repository and a small made-up template.
 *
 * Only the process edge is stood in, and strictly: `gh` (a script that answers the calls this path makes and
 * fails any other), the network address of the repository (git's `insteadOf`, with `remote get-url` read back as
 * GitHub's address), package managers (present only to fail), and the Agent SDK. The bare repository's
 * `pre-receive` hook records every push with whether Actions were on and which workflow files it carried, and
 * refuses any push while Actions are on: the order is asserted by the remote itself.
 *
 * `outside-rehearsal.test.ts` covers what comes after: porting, the content and the page loop.
 */
import { execFileSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildIntake, emptyForm } from "../../../cockpit/src/lib/wizard.ts";
import { mergeScope } from "../../src/hub/auto-merge.ts";
import { confirmContract, contractView } from "../../src/hub/contract.ts";
import { readEvents } from "../../src/hub/data.ts";
import { runDiscovery } from "../../src/hub/discovery.ts";
import type { DispatchResult } from "../../src/hub/dispatch.ts";
import { runGolden } from "../../src/hub/golden-step.ts";
import { runInventory } from "../../src/hub/inventory-step.ts";
import type { PageLoopDeps } from "../../src/hub/page-loop.ts";
import { runPlan } from "../../src/hub/plan-step.ts";
import { type RunLoopDeps, runRunLoop } from "../../src/hub/run-loop.ts";
import { runSteps } from "../../src/hub/run-steps.ts";
import { type Exec, launchMigration } from "../../src/intake/launch.ts";
import { crawlInventory } from "../../src/migrate/inventory-crawl.ts";
import { resolveMilestone } from "../../src/migrate/milestones.ts";
import { loadPlan } from "../../src/migrate/plan.ts";
import { getTarget } from "../../src/migrate/targets/index.ts";
import { answerQuestion, readQuestions } from "../../src/questions.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { INIT, success } from "./dispatch.rig.ts";
import { PROD, capture, record, storeFetch } from "./outside.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

/** The one Agent SDK call this path makes: scout's `find-conventions`. Anything else is a failure of the test. */
const sdk = vi.hoisted(() => ({
  reply: null as null | ((p: { prompt: unknown; options: Options }) => AsyncGenerator<SDKMessage>),
}));
vi.mock("@anthropic-ai/claude-agent-sdk", async (real) => {
  const mod = await real<typeof import("@anthropic-ai/claude-agent-sdk")>();
  return {
    ...mod,
    query: (p: { prompt: unknown; options: Options }) => {
      if (!sdk.reply) throw new Error("unexpected Agent SDK call");
      return Object.assign(sdk.reply(p), { close: () => {} });
    },
  };
});

const REPO = "deco-sites/acme-faststore";
const TEMPLATE = getTarget("faststore-deco-file")?.bootstrap?.template as string;
const BRANCH = "parity/migration";
const REAL_GIT = execFileSync("sh", ["-c", "command -v git"], { encoding: "utf8" }).trim();
const SED = execFileSync("sh", ["-c", "command -v sed"], { encoding: "utf8" }).trim();

interface World {
  exists: boolean;
  actions: boolean;
  /** Pushes the remote refuses next (a protection, a network cut), counted down. */
  refusePushes: number;
  cloneFails: boolean;
  /** `gh repo create` makes the repository and then fails (a timeout on the answer). */
  createErrs: boolean;
}
type Call =
  | { kind: "gh"; argv: string[]; unexpected?: true }
  | { kind: "push"; refs: string[]; actions: boolean; workflows: string[]; refused?: string }
  | { kind: "tool"; argv: string[] };

let tmp: ReturnType<typeof makeTmpDir>;
let root: string;
let bare: string;
let worldFile: string;
let callsFile: string;
let tpl: string;

const world = (): World => JSON.parse(readFileSync(worldFile, "utf8"));
const setWorld = (w: Partial<World>) =>
  writeFileSync(worldFile, JSON.stringify({ ...world(), ...w }));
const calls = (): Call[] =>
  existsSync(callsFile)
    ? readFileSync(callsFile, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((l) => JSON.parse(l))
    : [];
const gh = () => calls().filter((c): c is Extract<Call, { kind: "gh" }> => c.kind === "gh");
const pushes = () => calls().filter((c): c is Extract<Call, { kind: "push" }> => c.kind === "push");
const realGit = (cwd: string, ...args: string[]) =>
  execFileSync(REAL_GIT, ["-C", cwd, ...args], { encoding: "utf8" }).trim();
const put = (base: string, f: string, body: string) => {
  mkdirSync(dirname(join(base, f)), { recursive: true });
  writeFileSync(join(base, f), body);
};
const script = (file: string, body: string) => {
  writeFileSync(file, body);
  chmodSync(file, 0o755);
};

/** `gh`, as this path calls it: each call exactly, and any other one fails and is recorded as unexpected. */
function fakeGh(bin: string) {
  script(
    join(bin, "gh"),
    `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const W = ${JSON.stringify(worldFile)}, L = ${JSON.stringify(callsFile)}, GIT = ${JSON.stringify(REAL_GIT)};
const R = ${JSON.stringify(REPO)}, T = ${JSON.stringify(TEMPLATE)}, BARE = ${JSON.stringify(bare)}, TPL = ${JSON.stringify(tpl)};
const argv = process.argv.slice(2), a = argv.join(" ");
const w = JSON.parse(fs.readFileSync(W, "utf8"));
const save = () => fs.writeFileSync(W, JSON.stringify(w));
const log = (o) => fs.appendFileSync(L, JSON.stringify({ kind: "gh", argv, ...o }) + "\\n");
const out = (s, code = 0) => { (code ? process.stderr : process.stdout).write(s + "\\n"); process.exit(code); };
const missing = () => out("GraphQL: Could not resolve to a Repository with the name '" + R + "'. (repository)", 1);
log({});
if (a === "repo view " + R + " --json nameWithOwner") w.exists ? out(JSON.stringify({ nameWithOwner: R })) : missing();
else if (a === "repo create " + R + " --private --add-readme") {
  if (w.exists) out("GraphQL: Name already exists on this account (createRepository)", 1);
  const seed = fs.mkdtempSync(BARE + "-seed-");
  execFileSync(GIT, ["init", "-q", "-b", "main", seed]);
  fs.writeFileSync(seed + "/README.md", "# acme-faststore\\n");
  const id = ["-c", "user.email=gh@example.com", "-c", "user.name=gh"];
  execFileSync(GIT, ["-C", seed, "add", "-A"]);
  execFileSync(GIT, ["-C", seed, ...id, "commit", "-qm", "Initial commit"]);
  // GitHub's own first commit, before any switch: the hook lets the creation through.
  execFileSync(GIT, ["-C", seed, "push", "-q", BARE, "main"], { env: { ...process.env, FAKE_GH_CREATE: "1" } });
  fs.rmSync(seed, { recursive: true, force: true });
  w.exists = true; save();
  if (w.createErrs) out("error connecting to api.github.com (fake)", 1);
  out("https://github.com/" + R);
}
else if (a === "repo view " + R + " --json defaultBranchRef --jq .defaultBranchRef.name") w.exists ? out("main") : missing();
else if (a === "api repos/" + R + "/actions/permissions --jq .enabled") w.exists ? out(String(w.actions)) : out("HTTP 404", 1);
else if (a === "api -X PUT repos/" + R + "/actions/permissions -F enabled=false") { w.actions = false; save(); out(""); }
else if (a === "api repos/" + T + "/commits/HEAD --jq .sha") out(execFileSync(GIT, ["-C", TPL, "rev-parse", "HEAD"], { encoding: "utf8" }).trim());
else if (argv[0] === "repo" && argv[1] === "clone" && argv[2] === T && argv.slice(4).join(" ") === "-- --depth 1") {
  if (w.cloneFails) out("fatal: the template could not be fetched (fake)", 1);
  execFileSync(GIT, ["clone", "-q", "--depth", "1", "file://" + TPL, argv[3]]);
  out("");
}
else if (a === "api -i /") out("HTTP/2.0 200 OK\\nX-Oauth-Scopes: repo, workflow\\n\\n{}");
else { log({ unexpected: true }); out("unscripted gh: " + a, 97); }
`,
  );
}

/** git, whose `remote get-url` says GitHub's address back where `insteadOf` put the local one. */
function gitShim(bin: string) {
  script(
    join(bin, "git"),
    `#!/bin/sh
case " $* " in
  *" get-url "*) out=$("${REAL_GIT}" "$@"); s=$?; [ -n "$out" ] && printf '%s\\n' "$out" | "${SED}" "s#^${bare}\\$#https://github.com/${REPO}.git#"; exit $s ;;
esac
exec "${REAL_GIT}" "$@"
`,
  );
}

/** What must not run at setup: each one is recorded and fails. */
function forbidden(bin: string) {
  for (const tool of ["bun", "bunx", "npm", "npx", "pnpm", "yarn", "node", "claude"])
    script(
      join(bin, tool),
      `#!${process.execPath}
require("node:fs").appendFileSync(${JSON.stringify(callsFile)}, JSON.stringify({ kind: "tool", argv: [${JSON.stringify(tool)}, ...process.argv.slice(2)] }) + "\\n");
process.stderr.write("unexpected ${tool}\\n"); process.exit(97);
`,
    );
}

/** The remote's record of every push: refs, whether Actions were on, workflow files; refused while Actions are on. */
function hook() {
  script(
    join(bare, "hooks", "pre-receive"),
    `#!${process.execPath}
const fs = require("node:fs");
const { execFileSync } = require("node:child_process");
const W = ${JSON.stringify(worldFile)}, L = ${JSON.stringify(callsFile)}, GIT = ${JSON.stringify(REAL_GIT)};
const w = JSON.parse(fs.readFileSync(W, "utf8"));
const lines = fs.readFileSync(0, "utf8").trim().split("\\n").filter(Boolean);
const refs = [], workflows = [];
for (const l of lines) {
  const [, sha, ref] = l.split(" ");
  refs.push(ref);
  if (/^0+$/.test(sha)) continue;
  const files = execFileSync(GIT, ["ls-tree", "-r", "--name-only", sha], { encoding: "utf8" }).split("\\n");
  workflows.push(...files.filter((f) => /^\\.github\\/workflows\\//.test(f)));
}
const created = process.env.FAKE_GH_CREATE === "1";
let refused = null;
if (!created && w.actions !== false) refused = "Actions are on";
else if (!created && w.refusePushes > 0) { w.refusePushes--; fs.writeFileSync(W, JSON.stringify(w)); refused = "refused (fake)"; }
if (!created) fs.appendFileSync(L, JSON.stringify({ kind: "push", refs, actions: w.actions !== false, workflows, ...(refused ? { refused } : {}) }) + "\\n");
if (refused) { process.stderr.write(refused + "\\n"); process.exit(1); }
`,
  );
}

/**
 * A small made-up template, shaped as the real one's top level (a Next app, a yarn lockfile, the store's account in
 * `discovery.config.js`), plus a CI workflow the real one does not have: pushed, it must find Actions off.
 */
function template() {
  execFileSync(REAL_GIT, ["init", "-q", "-b", "main", tpl]);
  put(
    tpl,
    "package.json",
    JSON.stringify({
      name: "faststore-next-template",
      private: true,
      scripts: { build: "next build" },
    }),
  );
  put(tpl, "yarn.lock", "# yarn lockfile v1\n");
  put(
    tpl,
    "discovery.config.js",
    "module.exports = {\n  api: {\n    storeId: process.env.VTEX_STORE_ID || 'your-vtex-account',\n  },\n};\n",
  );
  put(tpl, "src/styles/starter-theme.css", "@theme {\n  --color-main: #000;\n}\n");
  put(tpl, ".deco/index.ts", "export default {}\n");
  put(tpl, ".github/workflows/ci.yml", "on: [push]\njobs: {}\n");
  realGit(tpl, "add", "-A");
  realGit(tpl, "-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-qm", "template");
}

beforeEach(() => {
  tmp = makeTmpDir("parity-setup-");
  root = realpathSync(tmp.path);
  bare = join(root, "remote.git");
  worldFile = join(root, "world.json");
  callsFile = join(root, "calls.jsonl");
  tpl = join(root, "template");
  const bin = join(root, "bin");
  mkdirSync(bin);
  execFileSync(REAL_GIT, ["init", "-q", "--bare", "-b", "main", bare]);
  writeFileSync(
    worldFile,
    JSON.stringify({
      ...{ exists: false, actions: true, refusePushes: 0 },
      ...{ cloneFails: false, createErrs: false },
    }),
  );
  template();
  fakeGh(bin);
  gitShim(bin);
  forbidden(bin);
  hook();
  const gitconfig = join(root, "gitconfig");
  writeFileSync(
    gitconfig,
    `[user]\n\temail = hub@example.com\n\tname = hub\n[url "${bare}"]\n\tinsteadOf = https://github.com/${REPO}.git\n[protocol "file"]\n\tallow = always\n`,
  );
  vi.stubEnv("PATH", bin);
  vi.stubEnv("GIT_CONFIG_GLOBAL", gitconfig);
  vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
  vi.stubEnv("PARITY_HUB_URL", "");
  sdk.reply = null;
});
afterEach(() => {
  vi.unstubAllEnvs();
  tmp.cleanup();
});

/** The form as a person fills it for this store with the "as is" preset: every other field is its default. */
function formIntake() {
  return buildIntake({
    ...emptyForm(),
    prodUrl: PROD,
    brand: "acme",
    platform: "vtex-io",
    targetId: "faststore-deco-file",
    targetChosen: true,
  });
}

/** The launcher's process edge: only the folder and `git init` of a new target, done for real. */
const launchExec: Exec = {
  run(cmd) {
    if (cmd[0] === "mkdir" && cmd[1] === "-p") {
      mkdirSync(cmd[2] as string, { recursive: true });
      return { status: 0, stdout: "" };
    }
    if (cmd[0] === "git" && cmd[1] === "init") {
      execFileSync(REAL_GIT, cmd.slice(1));
      return { status: 0, stdout: "" };
    }
    throw new Error(`unexpected launch command: ${cmd.join(" ")}`);
  },
  exists: existsSync,
};

/** The form's submit with `start`: launch as the hub conducts, then the owner's one confirmation (`hub.ts`, launch). */
async function submit() {
  const intake = formIntake();
  const r = await launchMigration(
    { intake, conductor: "hub", root: join(root, "migrations") },
    launchExec,
  );
  expect(r.migrate).toBe("hub");
  const dir = join(r.plan.targetDir, ".parity");
  const ok = confirmContract(dir, {
    revision: contractView(dir).revision,
    by: "owner@example.com",
  });
  expect(ok.ok, JSON.stringify(ok)).toBe(true);
  return { dir, targetDir: r.plan.targetDir, intake };
}

const state = (dir: string) => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
const scripted = (o: unknown): DispatchResult =>
  ({
    ...{ status: "done", dispatchId: "d-scripted", sessionId: null, costUsd: 0, stepsLost: 0 },
    text: `PARITY_RESULT: ${JSON.stringify(o)}`,
  }) as DispatchResult;

/** `parity capture` and `--record`: the capture writes the target's starter theme beside it, as with `--target`. */
const seen = { capture: [] as string[][] };
const parity: PageLoopDeps["parity"] = async (args) => {
  if (args[0] === "capture") {
    seen.capture.push(args);
    await capture(args);
    const t = args.includes("--target")
      ? getTarget(args[args.indexOf("--target") + 1] as string)
      : null;
    if (t?.theme)
      put(
        join(args[args.indexOf("--out") + 1] as string, new URL(PROD).host),
        t.theme.filename,
        "@theme {\n  --color-brand: #c00;\n}\n",
      );
    return { exit: 0, out: "" };
  }
  if (args[0] === "ab-detect")
    return { exit: 0, out: JSON.stringify({ verdict: "none", sessions: [] }) };
  if (args[0] === "run" && args.includes("--record")) {
    record(args);
    return { exit: 0, out: "" };
  }
  return { exit: 2, out: `unscripted parity: ${args.join(" ")}` };
};

/** scout's `find-conventions`, read from the worktree it was given: the template's package manager and build. */
function scout() {
  const prompts: string[] = [];
  sdk.reply = async function* (p) {
    const prompt = String(p.prompt);
    prompts.push(prompt);
    if (!/^task: find-conventions$/m.test(prompt))
      throw new Error(`unexpected agent prompt: ${prompt.slice(0, 80)}`);
    const pkg = JSON.parse(readFileSync(join(String(p.options.cwd), "package.json"), "utf8"));
    yield INIT;
    yield success({
      result: `PARITY_RESULT: ${JSON.stringify({
        files: ["package.json"],
        rules: ["sections in src/components/sections"],
        gates: [`yarn ${Object.keys(pkg.scripts)[0]}`],
        packageManager: "yarn",
      })}`,
    });
  };
  return prompts;
}

/** The run loop as the hub starts it: the setup steps are `run-steps.ts`'s; production's side is the outside rig. */
function steps(dir: string, reached: string[], stop: AbortController): RunLoopDeps {
  const real = runSteps(dir, {});
  const store = storeFetch();
  return {
    ...real,
    steps: {
      ...real.steps,
      discovery: (signal) =>
        runDiscovery(
          { dir, signal },
          {
            dispatch: async () =>
              scripted({
                source: {
                  ...{ kind: "vtex-io", dir: null, liveKind: "vtex-io", confidence: "high" },
                  ...{ evidence: ["__RUNTIME__ in the page"], searched: [] },
                },
                siteProfile: "commerce",
                routes: null,
                milestones: [{ id: "scout", name: "Scout's own", pages: ["/"], flows: [] }],
              }),
          },
        ),
      inventory: (signal) =>
        runInventory(
          { dir, signal },
          {
            crawl: (o) =>
              crawlInventory(
                { ...o, bounds: { delayMs: 0 } },
                { fetch: (u) => store.fetch(u), sleep: async () => {} },
              ),
          },
        ),
      plan: (signal) => runPlan({ dir, signal }, { parity }),
      golden: (signal) => runGolden({ dir, signal }, { parity }),
      // The first porting slice is where this rehearsal ends: what it reads is asserted below.
      porting: async () => {
        reached.push("porting");
        stop.abort(new Error("the first porting slice"));
      },
    },
    page: async () => {
      throw new Error("no page loop in the setup rehearsal");
    },
    pollMs: 5,
  };
}

async function rehearse(dir: string) {
  const reached: string[] = [];
  const stop = new AbortController();
  const out = await runRunLoop({ dir, signal: stop.signal }, steps(dir, reached, stop));
  return { out, reached };
}

describe("the setup of a new repository for a live-only VTEX IO store into faststore-deco-file (#908)", () => {
  it("goes from the form's submit to the first porting slice asking nothing the form answered, Actions off before the first push", async () => {
    const prompts = scout();
    const { dir, targetDir, intake } = await submit();
    // The intake the form sends for this preset: a new repository, authorised by name; the hub merges.
    expect(intake).toMatchObject({
      target: { id: "faststore-deco-file" },
      autonomy: { authorized: [`create-repo:${REPO}`], merge: "hub" },
      scope: { milestones: [{ pages: ["home", "plp", "pdp", "cart", "checkout"] }] },
    });
    expect((intake.target as Record<string, unknown>).repo).toBeUndefined();

    const { out, reached } = await rehearse(dir);
    expect(reached).toEqual(["porting"]);
    expect(out).toMatchObject({ end: "paused", reason: "the first porting slice" });
    // Nothing was asked that the form answered. The one question is about the store's third-party app, which the
    // form does not ask (its default leaves such decisions to the owner); it holds nothing up.
    const asked = readQuestions(dir);
    expect(asked.map((q) => q.phase)).toEqual(["inventory-apps"]);
    expect(asked[0]?.kind).toBe("judgement");

    // ---- the process edge: only the calls this path makes, each once where it changes something ------------------
    expect(gh().length).toBeGreaterThan(5);
    expect(gh().filter((c) => c.unexpected)).toEqual([]);
    expect(calls().filter((c) => c.kind === "tool")).toEqual([]);
    expect(gh().filter((c) => c.argv[1] === "create")).toHaveLength(1);
    expect(prompts).toHaveLength(1);

    // ---- Actions off before the first push; nothing pushed while on ---------------------------------------------------
    const all = calls();
    const off = all.findIndex((c) => c.kind === "gh" && c.argv.includes("PUT"));
    const first = all.findIndex((c) => c.kind === "push");
    expect(off).toBeGreaterThan(-1);
    expect(first).toBeGreaterThan(off);
    expect(pushes().length).toBeGreaterThanOrEqual(2);
    for (const p of pushes()) expect(p, JSON.stringify(p)).toMatchObject({ actions: false });
    expect(pushes().filter((p) => p.refused)).toEqual([]);
    expect(world().actions).toBe(false);
    // Every push lands on the migration branch, never on the default one.
    for (const p of pushes()) expect(p.refs).toEqual([`refs/heads/${BRANCH}`]);
    // The template's workflow went up, and only ever onto a repository whose Actions were off: nothing ran it.
    expect(pushes().filter((p) => p.workflows.length).length).toBeGreaterThan(0);

    // ---- each step leaves what the next one reads ----------------------------------------------------------------------
    const s = state(dir);
    expect(s.target).toMatchObject({
      repo: REPO,
      platform: "faststore-deco-file",
      dir: targetDir,
      branch: BRANCH,
      defaultBranch: "main",
      actions: "disabled",
    });
    expect(s.conventions).toMatchObject({
      packageManager: "yarn",
      rules: ["sections in src/components/sections"],
      gates: ["yarn build"],
    });
    expect(s.milestones?.[0]?.pages).toEqual(["home", "plp", "pdp", "cart", "checkout"]);
    // The capture was asked for the target, and its starter theme is in the template copy.
    expect(seen.capture.at(-1)).toEqual(
      expect.arrayContaining(["--target", "faststore-deco-file"]),
    );
    expect(realGit(bare, "show", `${BRANCH}:src/styles/starter-theme.css`)).toMatch(
      /--color-main[\s\S]*--color-brand/,
    );
    expect(realGit(bare, "show", `${BRANCH}:package.json`)).toContain("faststore-next-template");
    const ends = readEvents(dir);
    const status = (type: string) => ends.filter((e) => e.type === type).map((e) => e.status);
    expect(status("target-repo-end")).toEqual(["ready"]);
    expect(status("template-end")).toEqual(["bootstrapped"]);
    // The store's account, which the detection found, is where the template reads it.
    expect(realGit(bare, "show", `${BRANCH}:discovery.config.js`)).toContain("'acme'");
    expect(status("conventions-end")).toEqual(["recorded"]);
    expect(status("transpile-end")).toEqual(["none"]);

    // ---- the merge target is the migration branch of the repository the hub created ---------------------------------
    expect(mergeScope(s, ends)).toEqual({ repo: REPO, base: BRANCH, migrationOnly: true });
    // The preflight before each write to the target read the credential's scopes, and let the writes through.
    expect(gh().some((c) => c.argv.join(" ") === "api -i /")).toBe(true);
    // The first milestone in the plan's pages: what the crawl found of it, and what it did not, said.
    expect(resolveMilestone(loadPlan(dir) ?? { pages: [] }, s.milestones[0])).toMatchObject({
      resolved: expect.arrayContaining(["/", "/women", "/shirt-a/p"]),
      missing: ["cart", "checkout"],
    });
    // The default branch holds only GitHub's first commit.
    expect(realGit(bare, "ls-tree", "--name-only", "main")).toBe("README.md");
  }, 60_000);

  it("a push refused right after the repository was created resumes without creating a second one", async () => {
    scout();
    const { dir } = await submit();
    setWorld({ refusePushes: 1 });
    const { out, reached } = await rehearse(dir);
    expect(reached).toEqual(["porting"]);
    expect(out.end).toBe("paused");
    expect(readQuestions(dir).map((q) => q.phase)).toEqual(["inventory-apps"]);
    expect(gh().filter((c) => c.argv[1] === "create")).toHaveLength(1);
    expect(gh().filter((c) => c.unexpected)).toEqual([]);
    const refused = pushes().filter((p) => p.refused);
    expect(refused).toHaveLength(1);
    expect(
      readEvents(dir)
        .filter((e) => e.type === "target-repo-end")
        .map((e) => e.status),
    ).toEqual(["failed", "ready"]);
    expect(state(dir).target).toMatchObject({ repo: REPO, branch: BRANCH, actions: "disabled" });
    for (const p of pushes()) expect(p.actions).toBe(false);
  }, 60_000);

  it("a template that cannot be fetched fails, keeps the repository and the state, and the next try finishes it", async () => {
    scout();
    const { dir } = await submit();
    setWorld({ cloneFails: true });
    // The template step's two tries both fail: the router asks a person, as for any step that fails twice.
    const first = await rehearse(dir);
    expect(first.reached).toEqual([]);
    expect(first.out.end).toBe("waiting");
    const parked = readQuestions(dir).filter(
      (q) => q.status === "open" && q.phase !== "inventory-apps",
    );
    expect(parked, JSON.stringify(parked)).toHaveLength(1);
    expect(parked[0]?.question).toMatch(/template/);
    const tries = readEvents(dir).filter((e) => e.type === "template-end");
    expect(tries.length).toBeGreaterThanOrEqual(1);
    for (const t of tries) expect(String(t.reason)).toMatch(/could not be cloned/);
    // The migration branch is where target-repo left it: the README and nothing half-copied.
    expect(realGit(bare, "ls-tree", "--name-only", BRANCH)).toBe("README.md");
    const before = state(dir);
    expect(before.target).toMatchObject({ repo: REPO, branch: BRANCH, actions: "disabled" });

    // The person fixes the template's access and says retry: the run goes on from the template, nothing redone.
    setWorld({ cloneFails: false });
    expect(answerQuestion(dir, parked[0]?.id as string, "retry", { by: "user" }).ok).toBe(true);
    const second = await rehearse(dir);
    expect(second.reached).toEqual(["porting"]);
    expect(gh().filter((c) => c.argv[1] === "create")).toHaveLength(1);
    expect(
      readEvents(dir)
        .filter((e) => e.type === "target-repo-end")
        .map((e) => e.status),
    ).toEqual(["ready"]);
    expect(
      readEvents(dir)
        .filter((e) => e.type === "template-end")
        .at(-1)?.status,
    ).toBe("bootstrapped");
    expect(state(dir).target).toEqual(before.target);
  }, 60_000);

  it("a create that fails after GitHub made the repository never creates a second one, and asks before touching its Actions", async () => {
    scout();
    const { dir } = await submit();
    setWorld({ createErrs: true });
    const { out } = await rehearse(dir);
    expect(gh().filter((c) => c.argv[1] === "create")).toHaveLength(1);
    expect(gh().filter((c) => c.unexpected)).toEqual([]);
    // Whose repository it is cannot be told from the outside any more: Actions are the owner's call, and nothing
    // was pushed while they are on.
    expect(out.end).toBe("waiting");
    const open = readQuestions(dir).filter((q) => q.status === "open" && q.phase === "repo-setup");
    expect(open.map((q) => q.blocks)).toEqual([`repo-setup: disable-actions:${REPO}`]);
    expect(pushes()).toEqual([]);
    expect(world().actions).toBe(true);
  }, 60_000);
});
