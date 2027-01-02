/**
 * The world of `hub-killed.test.ts`: one page of a migration whose hub is killed (SIGKILL) and started again, as
 * on a laptop. The run loop, its router, the page loop, the real dispatch, the real worker's worktrees and git on a
 * local bare remote are the real ones. Only the process edge is stood in, strictly (an unscripted call throws): the
 * model (scripted replies through the real dispatch), `parity`, GitHub's PRs and merge.
 *
 * Everything the edge remembers is on disk (`world.json` beside `.parity/`), never in memory: the hub that is
 * killed and the one that comes after are two processes, and GitHub outlives both.
 */
import { spawn } from "node:child_process";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { emitEvent } from "../../src/events.ts";
import type { Merger, PrFacts } from "../../src/hub/auto-merge.ts";
import { type DispatchInput, dispatch } from "../../src/hub/dispatch.ts";
import { type GitHub, type PageLoopDeps, runPageLoop } from "../../src/hub/page-loop.ts";
import { queueOf } from "../../src/hub/queue-overlay.ts";
import { type RunLoopOutcome, runRunLoop } from "../../src/hub/run-loop.ts";
import { localWorker } from "../../src/hub/worker.ts";
import { replaceGolden } from "../../src/migrate/golden.ts";
import { loadPlan, savePlan, setComponentVerified } from "../../src/migrate/plan.ts";
import { INIT, fakeSdk, git, success } from "./dispatch.rig.ts";
import { LOGIC, roomyInput } from "./page-loop.rig.ts";
import { JUDGED } from "../helpers/page-groups.ts";

export const PROD = "https://acme.example.com";
export const CAND = "https://cand.example.com";
const REPO = "acme/store";
const BRANCH = "parity/migration";
const CONFIRMED = "2026-01-01T00:00:00.000Z";

/** Where the hub is killed: it prints `AT <point>` there and never goes past it. */
export const KILL_POINTS = ["fixer", "push", "pr", "merge", "golden", "question"] as const;
export type Point = (typeof KILL_POINTS)[number] | "none";

export interface World {
  /** The page's score at each measurement, taken in order; the last one stays. */
  scores: number[];
  prs: Array<{ n: number; branch: string; state: "open" | "merged" }>;
  /** Every merge GitHub carried out, and every PR create it was asked for (a second one for a branch is refused). */
  merges: number[];
  creates: string[];
  /** What was called at the edge, in order, by whichever hub. */
  agents: string[];
  parity: string[][];
}

const worldFile = (dir: string) => join(dirname(dir), "world.json");
export const readWorld = (dir: string): World => JSON.parse(readFileSync(worldFile(dir), "utf8"));
function edit(dir: string, f: (w: World) => void) {
  const w = readWorld(dir);
  f(w);
  const tmp = `${worldFile(dir)}.${process.pid}`;
  writeFileSync(tmp, JSON.stringify(w));
  renameSync(tmp, worldFile(dir));
}

/** Where the first half leaves a run: the page ported and on the candidate, the contract confirmed. */
export function seed(r: { dir: string; work: string }, o: { merge: "hub" | "person" }) {
  const put = (f: string, v: unknown) => {
    mkdirSync(dirname(join(r.dir, f)), { recursive: true });
    writeFileSync(join(r.dir, f), JSON.stringify(v));
  };
  writeFileSync(
    join(r.work, "package.json"),
    JSON.stringify({ name: "acme-store", private: true, scripts: { build: "true" } }),
  );
  mkdirSync(join(r.work, "src"), { recursive: true });
  writeFileSync(join(r.work, "src", "Shelf.tsx"), "export const Shelf = () => null\n");
  git(r.work, "add", "-A");
  git(r.work, "commit", "-qm", "ported");
  git(r.work, "push", "-q", "origin", "main", `main:${BRANCH}`);
  put("migration-plan.json", {
    ...{ url: PROD, timestamp: CONFIRMED, target: { name: "faststore-v4" } },
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    pages: [{ path: "/", kind: "home", status: "code", components: ["Shelf"] }],
    components: [
      {
        ...{ name: "Shelf", role: "x", scope: "page", origin: "live-only", status: "done" },
        ...{ file: "src/Shelf.tsx", selector: ".shelf" },
      },
    ],
  });
  put("migration.json", {
    ...{ phase: "fix", round: 0, kind: "storefront-replatform" },
    source: { kind: "live-only", prodUrl: PROD },
    target: { repo: REPO, dir: r.work, branch: BRANCH, defaultBranch: "main", actions: "disabled" },
    autonomy: {
      ...{ mode: "autonomous", confirmedAt: CONFIRMED, decisions: "delegated" },
      contract: {
        ...(o.merge === "hub" ? { merge: { by: "hub", repo: REPO, base: BRANCH } } : {}),
        huntMinutes: 30,
      },
    },
    budget: { fixRounds: 3, maxParallel: 1, maxUsd: 500 },
    parity: { target: 95, preview: CAND },
    conventions: { packageManager: "bun", rules: [], gates: [] },
    queue: [],
  });
  emitEvent(r.dir, "inventory-end", { status: "complete" });
  const w: World = { scores: [71, 100], prs: [], merges: [], creates: [], agents: [], parity: [] };
  writeFileSync(worldFile(r.dir), JSON.stringify(w));
}

/** A recording of production, as `parity run --record` leaves one: what `replaceGolden` reads. */
export function recording(at: string, recordedAt: string) {
  mkdirSync(at, { recursive: true });
  writeFileSync(
    join(at, "context.json"),
    JSON.stringify({ recordedAt, prodUrl: PROD, viewports: ["mobile"], prodPages: [] }),
  );
  return at;
}

const after = (args: string[], flag: string) => args[args.indexOf(flag) + 1] as string;

/** One hub process: the run loop of `dir`, killed at `point` by the test. Returns when the run ends. */
export async function hub(dir: string, work: string, point: Point): Promise<RunLoopOutcome> {
  const stop = new AbortController();
  const at = (p: Point) => {
    if (p !== point) return;
    console.log(`AT ${p}`);
    // Synchronously: nothing of this process may run once it said where it is.
    for (;;) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60_000);
  };

  const parity: PageLoopDeps["parity"] = async (args) => {
    edit(dir, (w) => w.parity.push(args));
    const verb = ["qa", "route", "plan"].includes(args[0] ?? "")
      ? args.slice(0, 2).join(" ")
      : args[0];
    switch (verb) {
      case "run": {
        let score = 0;
        edit(dir, (w) => {
          score = (w.scores.length > 1 ? w.scores.shift() : w.scores[0]) as number;
        });
        const id = `r-${Date.now()}-${process.pid}`;
        const issues = Array.from({ length: score >= 95 ? 0 : 8 }, (_, i) => ({
          ...{ id: `home-i${i}`, severity: "high", category: "visual", page: "/", check: "dom" },
          summary: `finding ${i}`,
        }));
        const side = (s: string) => ({
          ...{ side: s, viewport: "mobile" },
          pages: [{ url: `${s === "prod" ? PROD : CAND}/`, status: 200 }],
        });
        mkdirSync(join(dir, "runs", id), { recursive: true });
        writeFileSync(
          join(dir, "runs", id, "report.json"),
          JSON.stringify({
            ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues },
            ...{ prodUrl: PROD, candUrl: CAND, flowCaptures: [side("prod"), side("cand")] },
            checks: [...JUDGED, { name: "web-vitals-mobile", status: "pass" }],
            verdict: { status: score >= 95 ? "pass" : "warn", score },
          }),
        );
        return { exit: 1, out: "" };
      }
      case "summary":
        return { exit: 0, out: JSON.stringify({ run: args[1], score: 70, top: [] }) };
      case "qa file":
        emitEvent(dir, "findings-filed", {
          ...{ source: after(args, "--source") ?? "triage", round: Number(after(args, "--round")) },
          created: 1,
        });
        return { exit: 0, out: "{}" };
      case "route check":
        emitEvent(dir, "route-check", {
          pr: Number(after(args, "--pr")),
          verdict: "ok",
          missing: [],
        });
        return { exit: 0, out: "{}" };
      case "plan audit": {
        const plan = loadPlan(dir);
        if (!plan) throw new Error("no plan to audit");
        for (const c of after(args, "--only").split(","))
          setComponentVerified(plan, c, "pass", new Date().toISOString(), "audit", { page: "/" });
        savePlan(dir, plan);
        return {
          exit: 0,
          out: JSON.stringify({ identical: 1, differs: 0, inconclusive: 0, located: 1 }),
        };
      }
    }
    throw new Error(`unscripted parity call: ${args.join(" ")}`);
  };

  const headOf = (branch: string) =>
    git(join(dirname(dir), "remote.git"), "rev-parse", `refs/heads/${branch}`);
  const github: GitHub = {
    sync: async () => {
      const prs = readWorld(dir).prs;
      const cards: Record<string, object> = {};
      for (const c of queueOf(
        dir,
        JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")),
      ) as Array<{
        id: string;
        pr?: string | number;
      }>) {
        const pr = prs.find((p) => String(p.n) === String(c.pr) && p.state === "merged");
        if (pr)
          cards[c.id] = {
            pr: String(pr.n),
            status: "done",
            prState: "merged",
            mergedAt: new Date().toISOString(),
          };
      }
      writeFileSync(join(dir, "queue-sync.json"), JSON.stringify({ cards }));
    },
    find: async (branch) =>
      readWorld(dir).prs.find((p) => p.branch === branch && p.state === "open")?.n ?? null,
    head: async (n) => {
      const p = readWorld(dir).prs.find((x) => x.n === n);
      if (!p) throw new Error(`no PR ${n}`);
      return { branch: p.branch, sha: headOf(p.branch) };
    },
    preview: async (sha) => ({ url: `https://${sha.slice(0, 8)}.preview.example.com` }),
  };
  const merger: Merger = {
    read: async (repo, n): Promise<PrFacts> => {
      const p = readWorld(dir).prs.find((x) => x.n === n);
      if (!p || repo !== REPO) throw new Error(`no PR ${n} in ${repo}`);
      return {
        ...{ repo: REPO, base: BRANCH, head: headOf(p.branch), defaultBranch: "main" },
        ...{ state: p.state === "merged" ? "merged" : "open", mergeable: true, checks: [] },
      };
    },
    // GitHub merges at once; the hub that asked may die before it hears the answer.
    merge: async (_repo, n, sha) => {
      const p = readWorld(dir).prs.find((x) => x.n === n);
      if (!p || headOf(p.branch) !== sha) throw new Error("the head moved");
      if (p.state === "merged") throw new Error(`PR ${n} is already merged`);
      const m = join(dirname(dir), `merger-${process.pid}`);
      git(dirname(dir), "clone", "-q", "-b", BRANCH, join(dirname(dir), "remote.git"), m);
      const as = ["-c", "user.email=hub@example.com", "-c", "user.name=hub"];
      git(m, ...as, "merge", "-q", "--squash", sha);
      git(m, ...as, "commit", "-qm", `merge #${n}`);
      git(m, "push", "-q", "origin", BRANCH);
      edit(dir, (w) => {
        w.merges.push(n);
        for (const x of w.prs) if (x.n === n) x.state = "merged";
      });
      at("merge");
    },
  };

  /** The fixer as `agents/fixer.md` has it: a commit on its branch, pushed, its PR opened (`gh pr create`). */
  async function fixer(i: DispatchInput, env: Record<string, string | undefined>) {
    const branch = git(i.cwd, "rev-parse", "--abbrev-ref", "HEAD");
    const file = join(i.cwd, "src", `fix-${String(i.task?.card)}.txt`);
    writeFileSync(file, `${process.pid}\n`);
    git(i.cwd, "add", "-A");
    git(
      i.cwd,
      "-c",
      "user.email=fixer@example.com",
      "-c",
      "user.name=fixer",
      "commit",
      "-qm",
      "fix",
    );
    if (point === "fixer") {
      // What Claude Code starts and the hub's death does not stop: a process with the agent's environment.
      // `node`, as an agent is: macOS does not show the environment of its own binaries, `sleep` included.
      const kid = spawn(process.execPath, ["-e", "setTimeout(() => {}, 300000)"], {
        env: env as NodeJS.ProcessEnv,
        detached: true,
        stdio: "ignore",
      });
      kid.unref();
      console.log(`ORPHAN ${kid.pid}`);
      at("fixer");
    }
    git(i.cwd, "push", "-q", "origin", `HEAD:${branch}`);
    at("push");
    if (!readWorld(dir).prs.some((p) => p.branch === branch && p.state === "open"))
      edit(dir, (w) => {
        w.creates.push(branch);
        if (w.prs.some((p) => p.branch === branch && p.state === "open"))
          throw new Error(`a pull request for branch "${branch}" already exists`);
        w.prs.push({ n: w.prs.length + 1, branch, state: "open" });
      });
    at("pr");
    return 'PARITY_RESULT: {"ok": true, "signal": "order restored"}';
  }
  const said: Record<
    string,
    (i: DispatchInput, env: Record<string, string | undefined>) => string | Promise<string>
  > = {
    triager: (i) => {
      const issues = /^issues_path: (.*)$/m.exec(i.prompt)?.[1] ?? "";
      const id = `home-r${i.task?.round}`;
      writeFileSync(
        issues,
        JSON.stringify([
          {
            ...{ id, severity: "high", category: "visual", page: "/", check: "Shelf" },
            ...{ summary: "Shelf is out of order", verify: "parity section Shelf" },
          },
        ]),
      );
      return `PARITY_RESULT: {"issues_path": "x", "count": 1, "routes": {"${id}": {"kind": "logic", "route": ${JSON.stringify(LOGIC)}}}}`;
    },
    "card-reviewer": () => 'PARITY_RESULT: {"passed": 1, "rewritten": 0, "held": 0}',
    fixer,
    reviewer: () => 'PARITY_RESULT: {"approved": true, "blockers": []}',
    qa: () => 'PARITY_RESULT: {"approved": true, "verdict": "identical", "blockers": []}',
  };
  const agentDispatch = (i: DispatchInput) => {
    edit(dir, (w) => w.agents.push(i.agent));
    const say = said[i.agent];
    if (!say) throw new Error(`unscripted agent: ${i.agent}`);
    const sdk = fakeSdk(async function* (o) {
      yield INIT;
      yield success({ result: await say(i, (o.env ?? {}) as Record<string, string | undefined>) });
    });
    return dispatch(i, sdk.deps);
  };

  if (point === "golden") {
    // `replaceGolden` swaps by two renames; the hub dies between them.
    replaceGolden(dir, recording(join(dirname(dir), "rec-1"), "2026-01-01T00:00:00.000Z"));
    replaceGolden(dir, recording(join(dirname(dir), "rec-2"), "2026-02-01T00:00:00.000Z"), {
      rename: (from, to) => {
        renameSync(from, to);
        if (String(to).endsWith("golden.old")) at("golden");
      },
    });
  }

  const out = await runRunLoop(
    { dir, signal: stop.signal },
    {
      page: (page, signal) =>
        runPageLoop(
          { dir, page, signal },
          {
            worker: localWorker({
              ...{ dir, repoDir: work, pollMs: 20 },
              credential: () => ({ label: "rehearsal", env: {} }),
              dispatch: agentDispatch,
            }),
            ...{ github, merger, parity, pollMs: 5, input: roomyInput },
          },
        ),
      // The rehearsal ends where the round's verification would begin: one page is what a kill can break.
      steps: {
        verification: async () => {
          stop.abort(
            new Error("the page is closed: the round's verification is not this rehearsal's"),
          );
        },
      },
      preflight: async () => null,
      pollMs: 5,
    },
  );
  at("question");
  return out;
}
