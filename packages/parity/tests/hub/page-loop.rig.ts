import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { decideCapacity } from "../../src/commands/capacity.ts";
import { emitEvent } from "../../src/events.ts";
import { type ComponentShotTask, recordComponentShots } from "../../src/hub/component-shot.ts";
import { type DispatchInput, dispatch } from "../../src/hub/dispatch.ts";
import type { GitHub, PageLoopDeps } from "../../src/hub/page-loop.ts";
import { loadRouterInput } from "../../src/hub/router-input.ts";
import type { TaskResult, Worker, WorkerTask } from "../../src/hub/worker.ts";
import { INIT, fakeSdk, git, rig, success } from "./dispatch.rig.ts";
import { JUDGED } from "../helpers/page-groups.ts";

const steps = (...s: string[]) => s.map((step) => ({ step }));
export const LOGIC = steps("fixer", "build", "reviewer", "qa", "merge");
export const LIGHT = steps("fixer", "gate", "deterministic", "merge");
/** The real reader on an idle machine: the real one would decide how many agents run, and so what a test sees. */
export const roomyInput: typeof loadRouterInput = (dir, page, o) =>
  loadRouterInput(dir, page, {
    ...o,
    output: o.output ?? join(dir, "out"),
    capacity: decideCapacity({
      ...{ cores: 16, load1: 1, availableGB: 40, swapUsedGB: 0, swapTotalGB: 0 },
      freeDiskGB: 500,
    }),
  });
const CONFIRMED = "2026-01-01T00:00:00.000Z";
/** A head per writer that ran: `a…`, then `b…`. */
const headAfter = (writers: number) => ({
  branch: "parity/x",
  sha: "abcdef".charAt(Math.max(0, writers - 1) % 6).repeat(40),
});

export const card = (id: string, extra: object = {}) => ({
  ...{ id, title: `card ${id}`, status: "todo", severity: "high", page: "/", component: "Shelf" },
  ...{ round: 0, route: LOGIC, ...extra },
});

/** A migration of one page in a real `.parity/`, with every outside thing scripted: no model, no network. */
export function site(state: object = {}, pages = ["/"]) {
  const r = rig();
  const put = (name: string, v: unknown) => {
    mkdirSync(dirname(join(r.dir, name)), { recursive: true });
    writeFileSync(join(r.dir, name), JSON.stringify(v));
  };
  put("migration-plan.json", {
    url: "https://shop.example.com",
    timestamp: CONFIRMED,
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "faststore-v4" },
    pages: pages.map((path) => ({ path, kind: "home", status: "code", components: ["Shelf"] })),
    components: [
      {
        ...{ name: "Shelf", role: "x", scope: "page", origin: "live-only", status: "done" },
        ...{ file: "src/Shelf.tsx", selector: ".shelf" },
      },
    ],
  });
  put("migration.json", {
    ...{ phase: "fix", round: 0, stage: "pages" },
    source: { prodUrl: "https://shop.example.com" },
    target: { repo: "acme/store", branch: "trunk" },
    autonomy: { mode: "autonomous", confirmedAt: CONFIRMED, decisions: "delegated" },
    budget: { fixRounds: 3, maxParallel: 1 },
    parity: { target: 95, preview: "https://cand.example.com" },
    conventions: { packageManager: "bun", rules: [], gates: [] },
    queue: [],
    ...state,
  });

  /** What each agent does, by name: files it leaves, then its reply. Taken in order, the last one repeats. */
  const agents: Record<string, Array<(i: DispatchInput) => string>> = {
    triager: [
      (i) => {
        const at = /^issues_path: (.*)$/m.exec(i.prompt)?.[1] ?? "";
        const issue = {
          ...{ id: "shelf-order", severity: "high", category: "visual", page: "/", check: "Shelf" },
          ...{ summary: "The shelf is out of order", verify: "parity section Shelf" },
        };
        writeFileSync(at, JSON.stringify([issue]));
        return `PARITY_RESULT: {"issues_path": "x", "count": 1, "routes": {"shelf-order": {"kind": "logic", "route": ${JSON.stringify(LOGIC)}}}}`;
      },
    ],
    "card-reviewer": [() => 'PARITY_RESULT: {"passed": 1, "rewritten": 0, "held": 0}'],
    fixer: [() => 'PARITY_RESULT: {"ok": true, "signal": "8px → 0"}'],
    reviewer: [() => 'PARITY_RESULT: {"approved": true, "blockers": []}'],
    qa: [() => 'PARITY_RESULT: {"approved": true, "verdict": "identical", "blockers": []}'],
    security: [() => 'PARITY_RESULT: {"approved": true, "blockers": []}'],
  };
  /** What each command exits with, and what it writes. Same order rule. */
  const scores = [71];
  let runs = 0;
  const report = (score: number, status = score >= 95 ? "pass" : "warn", found?: object[]) => {
    const side = (s: string) => ({
      ...{ side: s, viewport: "mobile" },
      pages: [{ url: `https://${s}.example.com/`, status: 200 }],
    });
    // A page's score is the ruler over its findings: enough of them to be under the target.
    const eight = Array.from({ length: score >= 95 ? 0 : 8 }, (_, i) => ({
      ...{ id: `i${i}`, severity: "high", category: "visual", page: "/", check: "dom" },
      summary: `finding ${i}`,
    }));
    put(`runs/r-${++runs}/report.json`, {
      ...{ timestamp: new Date().toISOString(), viewports: ["mobile"], issues: found ?? eight },
      ...{ prodUrl: "https://shop.example.com", candUrl: "https://cand.example.com" },
      ...{ flowCaptures: [side("prod"), side("cand")], verdict: { status, score }, checks: JUDGED },
    });
  };
  /** What `plan audit` leaves: a verdict read on the page, for each component asked. */
  const audited = (args: string[], verdict: "pass" | "fail") => {
    const of = (flag: string) => args[args.indexOf(flag) + 1] ?? "";
    const plan = JSON.parse(readFileSync(join(r.dir, "migration-plan.json"), "utf8"));
    const names = of("--only").split(",");
    for (const c of plan.components)
      if (names.includes(c.name))
        c.verified = { at: new Date().toISOString(), verdict, against: "prod", page: of("--page") };
    put("migration-plan.json", plan);
    return { exit: verdict === "pass" ? 0 : 1 };
  };
  type Reply = { exit: number | null; out?: string };
  const next = <T>(xs: T[]): T => (xs.length > 1 ? xs.shift() : xs[0]) as T;
  const commands: Record<string, Array<(args: string[]) => Reply>> = {
    run: [
      () => {
        report(next(scores));
        return { exit: 1 };
      },
    ],
    "qa file": [
      (args) => {
        const round = Number(args[args.indexOf("--round") + 1]);
        emitEvent(r.dir, "findings-filed", { source: "triage", round, created: 1 });
        return { exit: 0 };
      },
    ],
    "route check": [
      (args) => {
        emitEvent(r.dir, "route-check", {
          ...{ pr: Number(args[args.indexOf("--pr") + 1]), verdict: "ok", missing: [] },
        });
        return { exit: 0 };
      },
    ],
    summary: [
      (args) => ({ exit: 0, out: JSON.stringify({ run: args[1], score: 98, top: [] }, null, 2) }),
    ],
    gate: [() => ({ exit: 0 })],
    // `gate --update-baseline`: the hub's own, so a scripted gate is not used up by it.
    baseline: [() => ({ exit: 0 })],
    heatmap: [() => ({ exit: 0 })],
    budget: [() => ({ exit: 0 })],
    "plan audit": [(args) => audited(args, "pass")],
    build: [() => ({ exit: 0 })],
  };

  const tasks: WorkerTask[] = [];
  const called: string[][] = [];
  let writers = 0;
  /** The real dispatch, prompt to verdict, with a scripted model. Only the worktrees are left out. */
  const worker: Worker = {
    async run(t, { signal }): Promise<TaskResult> {
      tasks.push(t);
      if ("argv" in t.job) {
        const got = next(commands.build ?? [])(t.job.argv);
        if (got.exit === null) return { status: "failed", reason: "did not start" };
        return { status: "done", exit: got.exit, output: "build log" };
      }
      const input = { ...t.job, dir: r.dir, id: t.id, cwd: r.work, signal };
      const say = next(agents[t.job.agent] ?? []);
      const sdk = fakeSdk(async function* (): AsyncGenerator<SDKMessage> {
        yield INIT;
        const result = say(input);
        if (t.write) writers++;
        yield success({ result });
      });
      return dispatch(input, sdk.deps);
    },
    close: async () => [],
  };
  const github: GitHub & { merged: () => void } = {
    sync: async () => {},
    find: async () => (writers ? 7 : null),
    head: async () => headAfter(writers),
    preview: async () => ({ url: "https://pr-7.example.com" }),
    merged() {
      const cards = Object.fromEntries(
        (
          JSON.parse(readFileSync(join(r.dir, "migration.json"), "utf8")).queue as Array<{
            id: string;
          }>
        ).map((c) => [
          c.id,
          { pr: "7", status: "done", prState: "merged", mergedAt: new Date().toISOString() },
        ]),
      );
      put("queue-sync.json", { cards });
    },
  };
  /** Each fixer's picture, as the hub asked for it: the real record, with a preview and a browser that are scripted. */
  const shots: ComponentShotTask[] = [];
  const deps: PageLoopDeps = {
    worker,
    github,
    pollMs: 5,
    // What the loop hands it (a deployed run's `ensure`) is kept: only the disk and the browser are scripted.
    shots: (dir, t, given) => {
      shots.push(t);
      return recordComponentShots(dir, t, {
        ensure: async (_, o) => ({ url: "http://127.0.0.1:1/", sha: o.sha, log: "", reused: true }),
        ...given,
        freeBytes: () => 2 ** 40,
        shoot: async () => ({ jpeg: Buffer.from([0xff, 0xd8, 0xff, 0xd9]), target: "component" }),
      });
    },
    parity: async (args) => {
      called.push(args);
      const name = args.includes("--update-baseline")
        ? "baseline"
        : commands[args[0] ?? ""]
          ? args[0]
          : args.slice(0, 2).join(" ");
      const got = next(commands[name ?? ""] ?? [])(args);
      return { exit: got.exit, out: got.out ?? "{}" };
    },
    input: roomyInput,
  };
  return {
    git: (...args: string[]) => git(r.work, ...args),
    ...{ ...r, put, audited, agents, commands, scores, report, tasks, called, github, deps, shots },
  };
}
