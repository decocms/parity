/**
 * The second half of a migration, rehearsed through the hub's real run loop (#908): from the pages of the first
 * milestone to go-live. The run loop, its router, each page's loop (triage, fixer, build, review, QA, the hub's own
 * merge), the round's verification and hunt, the go-live sources, the perf optimization and the go-live gate are the
 * real ones, with git on a local bare remote and the real worker's worktrees. Only the process edge is stood in, and
 * strictly (an unexpected call throws): `parity` children, `gh` (the PR list, the merge, the deploys), the agents'
 * model (scripted replies through the real dispatch).
 *
 * The setup half is `setup-rehearsal.test.ts`, the porting half `outside-rehearsal.test.ts`.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { emitEvent } from "../../src/events.ts";
import type { Merger, PrFacts } from "../../src/hub/auto-merge.ts";
import { readEvents, readJsonl } from "../../src/hub/data.ts";
import { type DispatchInput, dispatch } from "../../src/hub/dispatch.ts";
import { runPerfOptimization } from "../../src/hub/go-live-perf.ts";
import { runGoLiveSources } from "../../src/hub/go-live-sources.ts";
import { runGoLive } from "../../src/hub/go-live.ts";
import { type GitHub, type PageLoopDeps, runPageLoop } from "../../src/hub/page-loop.ts";
import { queueOf } from "../../src/hub/queue-overlay.ts";
import { verifyRound } from "../../src/hub/round-hunt.ts";
import { verifyKey } from "../../src/hub/round-verify.ts";
import { type RunLoopDeps, type RunLoopOutcome, runRunLoop } from "../../src/hub/run-loop.ts";
import type { Run } from "../../src/hub/target-repo.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { loadPlan, savePlan, setComponentVerified } from "../../src/migrate/plan.ts";
import { type Question, answerQuestion, readQuestions } from "../../src/questions.ts";
import { isScenarioPass, writeScenarioPass } from "../helpers/scenario-pass.ts";
import { INIT, failure, fakeSdk, git, rig, success } from "./dispatch.rig.ts";
import { LOGIC, roomyInput } from "./page-loop.rig.ts";
import { JUDGED } from "../helpers/page-groups.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

const PROD = "https://acme.example.com";
const CAND = "https://cand.example.com";
const REPO = "acme/store";
const BRANCH = "parity/migration";
const CONFIRMED = "2026-01-01T00:00:00.000Z";
const PAGES = {
  "/": { kind: "home", component: "Shelf" },
  "/women": { kind: "plp", component: "Grid" },
};
type Page = keyof typeof PAGES;

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("main", "main");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const put = (f: string, v: unknown) => {
  mkdirSync(dirname(join(r.dir, f)), { recursive: true });
  writeFileSync(join(r.dir, f), typeof v === "string" ? v : JSON.stringify(v));
};
const state = () => JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8"));
const open = () => readQuestions(r.dir).filter((q) => q.status === "open");

/** Where the first half leaves a run: the plan's pages ported and on the candidate, the contract confirmed. */
function migration(o: { fixRounds: number }) {
  const files: Record<string, string> = {
    "package.json": JSON.stringify({
      name: "acme-store",
      private: true,
      scripts: { build: "true" },
    }),
    "src/Shelf.tsx": "export const Shelf = () => null\n",
    "src/Grid.tsx": "export const Grid = () => null\n",
  };
  for (const [f, body] of Object.entries(files)) {
    mkdirSync(dirname(join(r.work, f)), { recursive: true });
    writeFileSync(join(r.work, f), body);
  }
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "ported");
  git(r.work, "push", "-q", "origin", "main", `main:${BRANCH}`);
  put("migration-plan.json", {
    url: PROD,
    timestamp: CONFIRMED,
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: Object.entries(PAGES).map(([path, p]) => ({
      ...{ path, kind: p.kind, status: "code", components: [p.component] },
    })),
    components: Object.values(PAGES).map((p) => ({
      ...{ name: p.component, role: "x", scope: "page", origin: "live-only", status: "done" },
      ...{ file: `src/${p.component}.tsx`, selector: `.${p.component.toLowerCase()}` },
    })),
  });
  put("migration.json", {
    ...{ phase: "fix", round: 0, kind: "storefront-replatform" },
    source: { kind: "live-only", prodUrl: PROD },
    target: { repo: REPO, dir: r.work, branch: BRANCH, defaultBranch: "main" },
    autonomy: {
      ...{ mode: "autonomous", confirmedAt: CONFIRMED, decisions: "delegated" },
      contract: { merge: { by: "hub", repo: REPO, base: BRANCH }, huntMinutes: 30 },
    },
    budget: { fixRounds: o.fixRounds, maxParallel: 1 },
    parity: { target: 95, preview: CAND },
    conventions: { packageManager: "bun", rules: [], gates: [] },
    queue: [],
  });
  // The first half's records this one reads: the inventory went through.
  emitEvent(r.dir, "inventory-end", { status: "complete" });
}

// ---- the process edge -----------------------------------------------------------------------------------

/** What each command and agent did, for the assertions; and what throws: anything nobody scripted. */
const seen = { parity: [] as string[][], gh: [] as string[][], agents: [] as string[], prs: 0 };
/**
 * The candidate's score of each page, measured one page at a time (the page loop) or together (the closing run),
 * taken in order; the last one stays. A page below 95 carries findings enough to read below it.
 */
const scores: Record<"page" | "closing", Record<Page, number[]>> = {
  page: { "/": [], "/women": [] },
  closing: { "/": [], "/women": [] },
};
const take = (xs: number[]) => (xs.length > 1 ? xs.shift() : xs[0]) as number;
let runs = 0;

function report(pages: Page[], scoreOf: (p: Page) => number, flows: string[] = []) {
  const read = new Map(pages.map((p) => [p, scoreOf(p)]));
  const score = (p: Page) => read.get(p) as number;
  const id = `r-${String(++runs).padStart(3, "0")}`;
  const issues = pages.flatMap((page) =>
    Array.from({ length: score(page) >= 95 ? 0 : 8 }, (_, i) => ({
      ...{ id: `${page}-i${i}`, severity: "high", category: "visual", page, check: "dom" },
      summary: `finding ${i} on ${page}`,
    })),
  );
  const side = (s: string) => ({
    ...{ side: s, viewport: "mobile" },
    pages: pages.map((p) => ({ url: `${s === "prod" ? PROD : CAND}${p}`, status: 200 })),
  });
  // The flows the candidate went through, each to the step readiness reads of it.
  const STEP: Record<string, string> = { login: "verify-account-area", checkout: "select-payment" };
  const went = flows
    .filter((f) => STEP[f])
    .map((flow) => ({
      flow,
      side: "cand",
      viewport: "mobile",
      pages: [],
      steps: [{ name: STEP[flow], status: "ok" }],
    }));
  const low = Math.min(...pages.map(score));
  put(`runs/${id}/report.json`, {
    ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues },
    ...{ prodUrl: PROD, candUrl: CAND, flowCaptures: [side("prod"), side("cand"), ...went] },
    // Perf judged and clean: the closing run's perf leg has a reading to stand on.
    checks: [...JUDGED, { name: "web-vitals-mobile", status: "pass" }],
    verdict: { status: low >= 95 ? "pass" : "warn", score: low },
  });
  return id;
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1] as string;
/** The readiness the go-live gate reads: every item but the cutover passes; the cutover once a person recorded it. */
let cutover = "unknown";

const parity: PageLoopDeps["parity"] = async (args) => {
  seen.parity.push(args);
  const verb =
    args[0] === "qa" || args[0] === "route" || args[0] === "plan"
      ? args.slice(0, 2).join(" ")
      : args[0];
  switch (verb) {
    case "run": {
      // The go-live's scenario pass: every cell captured and judged, nothing found.
      if (isScenarioPass(args)) {
        return { exit: 0, out: writeScenarioPass(args) };
      }
      const pages = after(args, "--pages").split(",") as Page[];
      const flows = after(args, "--flows").split(",");
      const closing = flows[0] !== "none";
      report(pages, (p) => take(scores[closing ? "closing" : "page"][p]), flows);
      return { exit: 1, out: "" };
    }
    case "summary":
      return { exit: 0, out: JSON.stringify({ run: args[1], score: 70, top: [] }) };
    case "qa file": {
      emitEvent(r.dir, "findings-filed", {
        ...{ source: after(args, "--source") ?? "triage", round: Number(after(args, "--round")) },
        created: 1,
      });
      return { exit: 0, out: "{}" };
    }
    case "route check":
      emitEvent(r.dir, "route-check", {
        pr: Number(after(args, "--pr")),
        verdict: "ok",
        missing: [],
      });
      return { exit: 0, out: "{}" };
    case "plan audit": {
      // As the real audit does: each component's verdict, into the plan.
      const plan = loadPlan(r.dir);
      if (!plan) throw new Error("no plan to audit");
      for (const c of after(args, "--only").split(","))
        setComponentVerified(plan, c, "pass", new Date().toISOString(), "audit", { page: "/" });
      savePlan(r.dir, plan);
      return {
        exit: 0,
        out: JSON.stringify({ identical: 2, differs: 0, inconclusive: 0, located: 2 }),
      };
    }
    case "drift":
      return {
        exit: 2,
        out: JSON.stringify({
          error: { code: "live_only", message: "a live-only source has no commits" },
        }),
      };
    case "benchmark": {
      const steps = [{ step: "home-load", ok: true, ms: 900, url: `${CAND}/` }];
      put(`runs/b-${++runs}/report.json`, {
        ...{ timestamp: new Date().toISOString(), viewports: ["mobile"] },
        sides: ["prod", "cand"].map((side) => ({ side, viewport: "mobile", steps })),
      });
      return { exit: 0, out: "" };
    }
    case "sweep":
      put(`runs/s-${++runs}/report.json`, {
        ...{ timestamp: new Date().toISOString(), mode: "sweep", issues: [] },
      });
      return { exit: 0, out: "" };
    case "vitals": {
      const id = `v-${++runs}`;
      put(`runs/${id}/report.json`, { timestamp: new Date().toISOString(), issues: [] });
      put(`runs/${id}/vitals.json`, { opportunities: [] });
      return { exit: 0, out: "" };
    }
    case "readiness": {
      const items = [
        ...["cards", "components", "coverage", "score"].map((id) => ({ id, status: "pass" })),
        { id: "cutover", status: cutover },
      ];
      const ready = cutover === "pass";
      return { exit: ready ? 0 : 1, out: JSON.stringify({ ready, items }) };
    }
  }
  throw new Error(`unscripted parity call: ${args.join(" ")}`);
};

/** GitHub: the PRs the fixers opened, by branch, merged only by the hub's merge below. */
const prs: Array<{ n: number; branch: string; state: "open" | "merged" }> = [];
const headOf = (branch: string) => git(r.remote, "rev-parse", `refs/heads/${branch}`);
const github: GitHub = {
  // What `parity queue sync` learns from GitHub: a card whose PR merged is done.
  sync: async () => {
    const queue = queueOf(r.dir, state()) as Array<{ id: string; pr?: string | number }>;
    const cards: Record<string, object> = {};
    for (const c of queue) {
      const pr = prs.find((p) => String(p.n) === String(c.pr) && p.state === "merged");
      if (pr)
        cards[c.id] = {
          pr: String(pr.n),
          status: "done",
          prState: "merged",
          mergedAt: new Date().toISOString(),
        };
    }
    put("queue-sync.json", { cards });
  },
  find: async (branch) => prs.find((p) => p.branch === branch && p.state === "open")?.n ?? null,
  head: async (n) => {
    const p = prs.find((x) => x.n === n);
    if (!p) throw new Error(`no PR ${n}`);
    return { branch: p.branch, sha: headOf(p.branch) };
  },
  preview: async (sha) => ({ url: `https://${sha.slice(0, 8)}.preview.example.com` }),
};
/** `gh pr create` as the fixer runs it: a second PR for one branch is refused, as GitHub does. */
function openPr(branch: string) {
  if (prs.some((p) => p.branch === branch && p.state === "open"))
    throw new Error(`a pull request for branch "${branch}" already exists`);
  seen.prs++;
  prs.push({ n: prs.length + 1, branch, state: "open" });
}
const merger: Merger = {
  read: async (repo, n): Promise<PrFacts> => {
    const p = prs.find((x) => x.n === n);
    if (!p || repo !== REPO) throw new Error(`no PR ${n} in ${repo}`);
    return {
      ...{ repo: REPO, base: BRANCH, head: headOf(p.branch), defaultBranch: "main" },
      ...{ state: p.state === "merged" ? "merged" : "open", mergeable: true, checks: [] },
    };
  },
  // A squash onto the migration branch, at the judged head only.
  merge: async (_repo, n, sha) => {
    const p = prs.find((x) => x.n === n);
    if (!p || headOf(p.branch) !== sha) throw new Error("the head moved");
    const m = join(dirname(r.dir), "merger");
    git(dirname(r.dir), "clone", "-q", "-b", BRANCH, r.remote, m);
    git(
      m,
      "-c",
      "user.email=hub@example.com",
      "-c",
      "user.name=hub",
      "merge",
      "-q",
      "--squash",
      sha,
    );
    git(
      m,
      "-c",
      "user.email=hub@example.com",
      "-c",
      "user.name=hub",
      "commit",
      "-qm",
      `merge #${n}`,
    );
    git(m, "push", "-q", "origin", BRANCH);
    (await import("node:fs")).rmSync(m, { recursive: true, force: true });
    p.state = "merged";
  },
};
/** `gh` as the go-live step runs it: the default branch, the PR list, the PR. Nothing else, and never a merge. */
const gh: Run = async (argv) => {
  seen.gh.push(argv);
  const a = argv.slice(1).join(" ");
  if (/^repo view acme\/store --json defaultBranchRef/.test(a))
    return { exit: 0, out: "main\n", err: "" };
  if (/^pr list --repo acme\/store --head parity\/migration --base main/.test(a))
    return { exit: 0, out: JSON.stringify(golive), err: "" };
  if (/^pr create --repo acme\/store --base main --head parity\/migration/.test(a)) {
    golive.push({ number: 90, url: "https://github.com/acme/store/pull/90", state: "OPEN" });
    return { exit: 0, out: "https://github.com/acme/store/pull/90\n", err: "" };
  }
  throw new Error(`unscripted gh call: ${a}`);
};
let golive: Array<{ number: number; url: string; state: string }> = [];

/** The agents, each as the model would answer through the real dispatch; an agent nobody scripted throws. */
type Say = (i: DispatchInput) => string | Promise<string>;
const agents: Record<string, Say[]> = {};
function script() {
  agents.triager = [
    (i) => {
      const at = /^issues_path: (.*)$/m.exec(i.prompt)?.[1] ?? "";
      const page = String(i.task?.page) as Page;
      const id = `${page === "/" ? "home" : "women"}-r${i.task?.round}`;
      const issue = {
        ...{ id, severity: "high", category: "visual", page, check: PAGES[page].component },
        ...{
          summary: `${PAGES[page].component} is out of order`,
          verify: `parity section ${PAGES[page].component}`,
        },
      };
      writeFileSync(at, JSON.stringify([issue]));
      return `PARITY_RESULT: {"issues_path": "x", "count": 1, "routes": {"${id}": {"kind": "logic", "route": ${JSON.stringify(LOGIC)}}}}`;
    },
  ];
  agents["card-reviewer"] = [() => 'PARITY_RESULT: {"passed": 1, "rewritten": 0, "held": 0}'];
  agents.fixer = [fixer];
  agents.reviewer = [() => 'PARITY_RESULT: {"approved": true, "blockers": []}'];
  agents.qa = [() => 'PARITY_RESULT: {"approved": true, "verdict": "identical", "blockers": []}'];
  agents.hunter = [() => 'PARITY_RESULT: {"verdict": "clean", "tested": 12, "issues_path": null}'];
}
/** The fixer: a commit on the branch it is given, pushed, and its PR opened (`agents/fixer.md`). */
function fixer(i: DispatchInput) {
  const branch = git(i.cwd, "rev-parse", "--abbrev-ref", "HEAD");
  const file = join(i.cwd, "src", `fix-${String(i.task?.card)}.txt`);
  writeFileSync(file, `${Date.now()}\n`);
  git(i.cwd, "add", "-A");
  git(
    i.cwd,
    "-c",
    "user.email=fixer@example.com",
    "-c",
    "user.name=fixer",
    "commit",
    "-qm",
    `fix ${i.task?.card}`,
  );
  git(i.cwd, "push", "-q", "origin", `HEAD:${branch}`);
  if (!prs.some((p) => p.branch === branch && p.state === "open")) openPr(branch);
  return 'PARITY_RESULT: {"ok": true, "signal": "order restored"}';
}

/** What the model does on the next call of an agent, in place of the scripted reply: a limit, a hang. */
const next: Partial<
  Record<string, (i: DispatchInput, signal: AbortSignal) => AsyncGenerator<SDKMessage>>
> = {};
function agentDispatch(i: DispatchInput) {
  seen.agents.push(`${i.agent}${i.task?.card ? ` ${i.task.card}` : ""}`);
  const once = next[i.agent];
  delete next[i.agent];
  const list = agents[i.agent];
  if (!once && !list?.length) throw new Error(`unscripted agent: ${i.agent}`);
  const sdk = fakeSdk(
    once
      ? () => once(i, i.signal ?? new AbortController().signal)
      : async function* () {
          yield INIT;
          const say = (list as Say[]).length > 1 ? (list as Say[]).shift() : (list as Say[])[0];
          yield success({ result: await (say as Say)(i) });
        },
  );
  return dispatch(i, sdk.deps);
}

// ---- the steps, as `run-steps.ts` binds them, on this edge ---------------------------------------------

const worker = () =>
  localWorker({
    ...{ dir: r.dir, repoDir: r.work, pollMs: 20 },
    credential: () => ({ label: "rehearsal", env: {} }),
    dispatch: agentDispatch,
  });
const pageLoop: RunLoopDeps["page"] = (page, signal) =>
  runPageLoop(
    { dir: r.dir, page, signal },
    { worker: worker(), github, merger, parity, pollMs: 5, input: roomyInput },
  );
const steps: RunLoopDeps["steps"] = {
  verification: async (signal) => {
    const s = state();
    emitEvent(r.dir, "verify-round-start", {
      key: verifyKey(Number(s.round) || 0, s.activeMilestone ?? null),
    });
    await verifyRound(
      { dir: r.dir, signal },
      { parity, dispatch: (i) => agentDispatch({ ...i, signal }) },
    );
  },
  "go-live-sources": async (signal) => {
    emitEvent(r.dir, "golive-sources-start", { key: `g${Number(state().round) || 0}` });
    await runGoLiveSources({ dir: r.dir, signal }, { parity });
  },
  "perf-optimization": (signal) =>
    runPerfOptimization(
      { dir: r.dir, signal },
      { parity, worker: worker(), github, env: {}, run: gh },
    ),
  "go-live": (signal) => runGoLive({ dir: r.dir, signal }, { parity, env: {}, run: gh }),
};

/** One start of the hub's run loop, as `parity loop run --run` makes it. */
const start = (signal?: AbortSignal) =>
  runRunLoop(
    { dir: r.dir, signal },
    { page: pageLoop, steps, preflight: async () => null, pollMs: 5 },
  );

function reset() {
  for (const k of ["parity", "gh", "agents"] as const) seen[k].length = 0;
  seen.prs = 0;
  prs.length = 0;
  golive = [];
  cutover = "unknown";
  runs = 0;
  for (const k of Object.keys(next)) delete next[k];
  for (const k of ["page", "closing"] as const)
    for (const p of Object.keys(PAGES) as Page[]) scores[k][p] = [];
  script();
}

// ---- what every path holds to --------------------------------------------------------------------------

/** No record says "done" while something is open: a page, a card, a question, an unmerged fix. */
function nothingDoneWhileOpen(out: RunLoopOutcome) {
  const s = state();
  const doneSaid = s.phase === "done" || out.why === "done";
  const plan = loadPlan(r.dir);
  const openCards = (s.queue ?? []).filter((c: { status?: string }) => c.status !== "done");
  if (doneSaid) {
    expect(open()).toEqual([]);
    expect(plan?.pages.filter((p) => p.status !== "done")).toEqual([]);
    expect(prs.filter((p) => p.state === "open")).toEqual([]);
  }
  // A closed page has a measurement at its target behind it, never a bare "done".
  for (const p of plan?.pages ?? [])
    if (p.status === "done") expect(p.closed?.score, p.path).toBeGreaterThanOrEqual(95);
  return { openCards };
}
/** Every question a person gets says what to do, and what to answer; none asks what the contract settled. */
function clearQuestions(qs: Question[]) {
  for (const q of qs) {
    expect(q.options?.length, q.id).toBeGreaterThan(0);
    expect(q.question?.length, q.id).toBeGreaterThan(40);
    // Delegated, autonomous, with the hub merging: none of these is a person's again.
    expect(q.question, q.id).not.toMatch(
      /confirm the (run )?contract|merge (PR|it) .*and answer "done"/i,
    );
  }
}
/**
 * Each step's cost and time are on record: every dispatch has its line in the usage ledger (tokens, time, and a cost
 * or `null` for a model the price table lacks, which the budget counts at the agent's ceiling) and its timed stop;
 * every step of a page loop and of the run has a start and an end.
 */
function costed() {
  const usage = readJsonl<Record<string, unknown>>(join(r.dir, "llm-usage.jsonl"));
  expect(seen.agents.length).toBeGreaterThan(0);
  expect(usage).toHaveLength(seen.agents.length);
  for (const u of usage) {
    expect(u.ms, JSON.stringify(u)).toEqual(expect.any(Number));
    // A dispatch the hub's death cut short has no tokens to say, and still its line and its time.
    if (u.outcome === "ok")
      expect(Number(u.input) + Number(u.output), JSON.stringify(u)).toBeGreaterThan(0);
    expect("costUsd" in u, JSON.stringify(u)).toBe(true);
  }
  const ev = readEvents(r.dir);
  const stops = ev.filter((e) => e.type === "agent-stop");
  expect(stops).toHaveLength(seen.agents.length);
  for (const e of stops) expect(e.durationMs, JSON.stringify(e)).toEqual(expect.any(Number));
  const started = ev.filter((e) => e.type === "step-start").map((e) => e.id);
  expect(started.length).toBeGreaterThan(0);
  const stopped = new Set(ev.filter((e) => e.type === "step-stop").map((e) => e.id));
  for (const id of started) expect(stopped.has(id), String(id)).toBe(true);
  const END: Record<string, string> = {
    verification: "verify-end",
    "go-live-sources": "golive-sources-end",
    "perf-optimization": "perf-opt-end",
    "go-live": "golive-end",
  };
  const runSteps = ev.filter((e) => e.type === "run-step-start");
  expect(runSteps.length).toBeGreaterThan(0);
  for (const s of runSteps) {
    const end = ev.find((e) => e.type === END[String(s.step)] && Number(e.seq) > Number(s.seq));
    expect(end, String(s.step)).toBeDefined();
  }
}

/** Starts the run loop until it waits on a person or stops; at most `max` starts. */
async function until(max = 3) {
  let out = await start();
  for (let i = 1; i < max && out.end === "paused"; i++) out = await start();
  return out;
}
const answer = (q: Question | undefined, said: string) => {
  expect(q, said).toBeDefined();
  expect(answerQuestion(r.dir, (q as Question).id, said, { by: "owner" }).ok).toBe(true);
};
const mainHead = () => git(r.remote, "rev-parse", "refs/heads/main");

describe("the second half of a migration, from the first milestone to go-live (#908)", () => {
  it("two rounds that improve end at the target; go-live reaches its PR and the owner, and never deploys", async () => {
    migration({ fixRounds: 3 });
    put("migration.json", { ...state(), target: { ...state().target, actions: "disabled" } });
    reset();
    const main = mainHead();
    // Round 0: the home is below target, fixed, merged by the hub, at target; the listing is at target alone.
    scores.page["/"] = [71, 100];
    scores.page["/women"] = [100, 80, 100];
    // Round 0's closing run sees the listing fall (the home's merge moved a shared component); round 1's does not.
    scores.closing["/"] = [100];
    scores.closing["/women"] = [80, 100];

    const out = await until();
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    expect(out.decisions).toEqual([
      ...["page / #1", "close /", "page /women #1", "close /women", "verification #1"],
      ...["reopen /women", "round 1 [/women]", "page /women #1", "close /women", "verification #1"],
      ...["phase go-live", "go-live-sources #1", "perf-optimization #1", "go-live #1"],
    ]);
    // Each round fixed its page: a triage, a fixer, a review and a QA per card, and a hunt per round.
    expect(seen.agents).toEqual([
      ...["triager", "card-reviewer", "fixer home-r0", "reviewer home-r0", "qa home-r0", "hunter"],
      ...[
        "triager",
        "card-reviewer",
        "fixer women-r1",
        "reviewer women-r1",
        "qa women-r1",
        "hunter",
      ],
    ]);
    // The hub merged each fix itself, into the migration branch, on the head that review, QA and build judged.
    const merged = readEvents(r.dir).filter((e) => e.type === "hub-merged");
    expect(merged.map((e) => [e.pr, e.base])).toEqual([
      [1, BRANCH],
      [2, BRANCH],
    ]);
    expect(seen.prs).toBe(2);
    const v = readEvents(r.dir).filter((e) => e.type === "verify-end");
    expect(v.map((e) => [e.round, e.status])).toEqual([
      [0, "failed"],
      [1, "passed"],
    ]);
    // The closing run measured the login and the checkout readiness judges: nothing was left "never ran".
    for (const e of v) expect(e.unmeasured).toEqual([]);
    const summaries = readEvents(r.dir).filter((e) => e.type === "round-summary");
    expect(summaries.map((e) => e.round)).toEqual([0, 1]);

    // Go-live: its PR to the default branch, opened once and never merged; one question per thing only a person does.
    expect(golive).toEqual([expect.objectContaining({ number: 90, state: "OPEN" })]);
    const asked = open();
    expect(asked.map((q) => q.blocks)).toEqual([
      "go-live: deploy",
      "go-live: actions",
      "go-live: dns",
    ]);
    clearQuestions(asked);
    expect(asked[0]?.question).toMatch(/PR #90.*The hub merges nothing/s);
    expect(state().phase).toBe("go-live");
    nothingDoneWhileOpen(out);

    // The owner did the three; the cutover items are not recorded yet: one question, and still not done.
    for (const q of asked) answer(q, "done");
    const held = await until();
    expect(held).toMatchObject({ end: "waiting" });
    expect(open().map((q) => q.blocks)).toEqual(["run: go-live cutover"]);
    clearQuestions(open());
    expect(state().phase).toBe("go-live");
    // Recorded as the site switched over: done, with nothing open.
    cutover = "pass";
    answer(open()[0], "retry");
    const done = await until();
    expect(done).toMatchObject({ end: "stop", why: "done" });
    expect(state().phase).toBe("done");
    nothingDoneWhileOpen(done);

    // Never on its own: no merge into the default branch, no deploy, no Actions switch, no DNS.
    expect(mainHead()).toBe(main);
    const verbs = seen.gh.map((a) => a.slice(1, 3).join(" "));
    expect(verbs.length).toBeGreaterThan(0);
    expect([...new Set(verbs)].sort()).toEqual(["pr create", "pr list", "repo view"]);
    expect(seen.gh.filter((a) => a[2] === "create")).toHaveLength(1);
    costed();
  }, 30_000);

  it("rounds that run out below the target park one question with the numbers, and never say done", async () => {
    migration({ fixRounds: 1 });
    reset();
    scores.page["/"] = [100];
    scores.page["/women"] = [100, 80, 90];
    scores.closing["/"] = [100];
    scores.closing["/women"] = [80];

    const out = await until();
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    const asked = open();
    expect(asked).toHaveLength(1);
    expect(asked[0]).toMatchObject({
      blocks: "run: verification r1",
      options: ["advance", "stop"],
    });
    // The facts to decide it: what is below target, by how much, and that the budget the owner set is spent.
    expect(asked[0]?.question).toMatch(/1 page\(s\) below target/);
    expect(asked[0]?.question).toMatch(/fix-round budget \(1\) is spent/);
    clearQuestions(asked);
    // The page loop did not close a page below its target: it is left, and said.
    expect(loadPlan(r.dir)?.pages.find((p) => p.path === "/women")?.status).not.toBe("done");
    expect(state().phase).toBe("fix");
    nothingDoneWhileOpen(out);
    // Asked once: started again, the run waits on the same question.
    const again = await start();
    expect(again).toMatchObject({ end: "waiting", questions: [asked[0]?.id] });
    expect(readQuestions(r.dir)).toHaveLength(1);
    // "stop" is the owner's, and ends the run where it is: nothing reads as done.
    answer(asked[0], "stop");
    const stopped = await start();
    expect(stopped).toMatchObject({ end: "stop", why: "owner" });
    expect(state().phase).toBe("fix");
    costed();
  }, 30_000);

  it("an account's usage limit in the middle of a round holds the run, which goes on once it resets", async () => {
    migration({ fixRounds: 3 });
    reset();
    scores.page["/"] = [71, 100];
    scores.page["/women"] = [100];
    scores.closing["/"] = [100];
    scores.closing["/women"] = [100];
    // The fixer's first dispatch is refused: the account is out until two seconds from now.
    const resetsAt = Math.ceil(Date.now() / 1000) + 2;
    next.fixer = async function* (): AsyncGenerator<SDKMessage> {
      yield INIT;
      yield {
        ...{ type: "rate_limit_event", session_id: "s", uuid: "u" },
        rate_limit_info: { status: "rejected", resetsAt },
      } as unknown as SDKMessage;
      yield failure("error_during_execution");
    };

    const out = await until();
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    const ev = readEvents(r.dir);
    // The page loop paused on the limit, with when it resets, and the run waited for it holding its lease.
    const paused = ev.filter((e) => e.type === "page-loop-end" && e.why === "usage-limit");
    expect(paused).toHaveLength(1);
    const waits = ev.filter((e) => e.type === "run-loop-wait" && e.for === "limit");
    expect(waits).toHaveLength(1);
    expect(waits[0]?.until).toBe(new Date(resetsAt * 1000).toISOString());
    expect(ev.filter((e) => e.type === "run-loop-start")).toHaveLength(1);
    // The limit is no failure: no question about it, the fixer was sent again, and the round went on to go-live.
    expect(readQuestions(r.dir).some((q) => /limit/i.test(q.question ?? ""))).toBe(false);
    expect(seen.agents.filter((a) => a === "fixer home-r0")).toHaveLength(2);
    expect(seen.prs).toBe(1);
    expect(out.decisions).toEqual(expect.arrayContaining(["phase go-live", "go-live #1"]));
    expect(open().map((q) => q.blocks)).toEqual([
      "go-live: deploy",
      "go-live: actions",
      "go-live: dns",
    ]);
    nothingDoneWhileOpen(out);
    costed();
  }, 30_000);

  it("the hub dying in the middle of a fix starts again with no PR opened twice and no card lost", async () => {
    migration({ fixRounds: 3 });
    // The owner kept Actions on at repo-setup: go-live has nothing to turn back on, and does not ask.
    const kept = readQuestions(r.dir).length;
    expect(kept).toBe(0);
    const { parkQuestion } = await import("../../src/questions.ts");
    const q = parkQuestion(r.dir, {
      code: "agent",
      ...{
        kind: "hard-stop",
        phase: "repo-setup",
        options: ["disable", "keep on"],
        applied: "blocked",
      },
      ...{
        blocks: `repo-setup: disable-actions:${REPO}`,
        question: "Switch GitHub Actions off on acme/store?",
      },
    });
    answer(q.ok ? q.value : undefined, "keep on");
    reset();
    scores.page["/"] = [71, 100];
    scores.page["/women"] = [100];
    scores.closing["/"] = [100];
    scores.closing["/women"] = [100];
    // The fixer pushes its commit and opens its PR; then the hub process dies under it.
    const dying = new AbortController();
    next.fixer = async function* (i): AsyncGenerator<SDKMessage> {
      yield INIT;
      fixer(i);
      dying.abort(new Error("the hub process died"));
      await new Promise((ok) => setTimeout(ok, 200));
      yield success({ result: 'PARITY_RESULT: {"ok": true}' });
    };

    const died = await start(dying.signal);
    expect(died).toMatchObject({ end: "paused" });
    expect(seen.prs).toBe(1);
    const card = () =>
      (queueOf(r.dir, state()) as Array<{ id: string; status?: string }>).find(
        (c) => c.id === "home-r0",
      );
    expect(card()).toBeDefined();
    expect(card()?.status).not.toBe("done");

    const out = await until();
    expect(out).toMatchObject({ end: "waiting", why: "answer" });
    // The PR the dead fixer opened was found and carried on: never a second one, and the card ended merged.
    expect(seen.prs).toBe(1);
    expect(prs).toEqual([expect.objectContaining({ n: 1, state: "merged" })]);
    expect(
      readEvents(r.dir)
        .filter((e) => e.type === "hub-merged")
        .map((e) => e.pr),
    ).toEqual([1]);
    expect(card()?.status).toBe("done");
    // Go-live, without the question the owner answered at repo-setup.
    expect(open().map((q) => q.blocks)).toEqual(["go-live: deploy", "go-live: dns"]);
    nothingDoneWhileOpen(out);
    costed();
  }, 30_000);
});
