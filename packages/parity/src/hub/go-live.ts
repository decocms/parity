/**
 * The go-live gate and the hand-over (#965 g), as a step the run loop calls in the phase `go-live`. It replaces
 * "Go-live" of `skills/migration-orchestrator/phases/parity.md` (readiness, the human-only cutover, `done`).
 *
 *   - It starts only after the go-live sources passed this round (`go-live-sources.ts`), or held and a person
 *     accepted the round (`heldBlocks`), and the perf optimization ended (`go-live-perf.ts`).
 *   - The gate is `parity readiness --cutover`. Exit 2, or an item it could not judge, is never a pass.
 *   - Once every item but the cutover passes, the hub opens the go-live PR from the migration branch to the
 *     default branch, and never merges it. The cutover items can only be verified while the site switches over,
 *     which needs that PR; they hold `done`, not the PR. A migration that lands on the default branch itself has
 *     no PR to open: the hand-over is about that branch's head.
 *   - The deploy, Actions and DNS are a person's: one question each, with what to do and how to check it.
 *     OWNER DECISION PENDING (#965, "For the owner"): whether any of the three may be automated. Until it is
 *     decided, a person does all three.
 *   - `done` only when the gate passes with the cutover and each of the three is answered "done".
 *   - Every `gh` call goes through `deps.run` with `deps.env`: the credential is the caller's.
 */
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import { readEvents, readJson } from "./data.ts";
import { type PerfOptRecord, lastPerfOptimization } from "./go-live-perf.ts";
import { heldBlocks, lastGoLiveSources } from "./go-live-sources.ts";
import type { Json } from "./page-loop-record.ts";
import type { PageLoopDeps } from "./page-loop.ts";
import { MIGRATION_BRANCH, type Run } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

export type HandOver = "deploy" | "actions" | "dns";
export const HAND_OVER: readonly HandOver[] = ["deploy", "actions", "dns"];

export interface GoLiveRecord {
  /** `waiting`: ready, and waiting for a person (an answer or the cutover items). */
  status: "done" | "waiting" | "not-ready" | "inconclusive" | "failed";
  reason: string;
  failing: string[];
  unknown: string[];
  pr?: { number: number; url: string };
  questions: Array<{ item: HandOver; id: string; answer?: string }>;
}
export interface GoLiveOptions {
  dir: string;
  signal?: AbortSignal;
}
export interface GoLiveDeps {
  parity: PageLoopDeps["parity"];
  /** The environment of every `gh` call: the organization's credential, from the caller. */
  env: NodeJS.ProcessEnv;
  run?: Run;
}

export async function runGoLive(o: GoLiveOptions, deps: GoLiveDeps): Promise<GoLiveRecord> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const rec: GoLiveRecord = {
    status: "inconclusive",
    reason: "",
    failing: [],
    unknown: [],
    questions: [],
  };
  const end = (status: GoLiveRecord["status"], reason: string) => {
    Object.assign(rec, { status, reason });
    emitEvent(dir, "golive-end", { ...rec });
    return rec;
  };
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const events = readEvents(dir) as Array<{ type: string; [k: string]: unknown }>;
  const round = Number(state.round) || 0;
  const sources = lastGoLiveSources(events, `g${round}`);
  // A round the sources held, that a person answered "advance" to: their call, on record, and the gate below
  // still judges the drift and the sweep from disk.
  const accepted =
    readQuestions(dir)
      .filter((q) => q.blocks === heldBlocks(round))
      .at(-1)
      ?.answer?.trim()
      .toLowerCase() === "advance";
  if (sources?.status !== "passed" && !(sources && accepted))
    return end(
      "inconclusive",
      `the go-live sources of this round have ${sources ? `ended ${sources.status}` : "not run"}`,
    );
  const perf = lastPerfOptimization(events, state);
  if (!perf || perf.status === "inconclusive")
    return end(
      "inconclusive",
      `the perf optimization has not ended${perf ? `: ${perf.reason}` : ""}`,
    );

  // ---- the gate -----------------------------------------------------------------------------------
  const r = await deps.parity(["readiness", "--dir", dir, "--cutover", "--json"], signal);
  const out = parse(r.out);
  if (!Array.isArray(out?.items) || (r.exit !== 0 && r.exit !== 1 && r.exit !== 2))
    return end("inconclusive", `parity readiness said nothing (exit ${r.exit}): ${tail(r)}`);
  const items = out.items as Array<{ id: string; status: string; detail?: string }>;
  rec.failing = items.filter((i) => i.status === "fail").map((i) => i.id);
  rec.unknown = items.filter((i) => i.status === "unknown").map((i) => i.id);
  // With no cutover item the gate compared nothing at the switch (`cutoverNote`): an empty go-live list is not ready.
  const ready = r.exit === 0 && out.ready === true && items.some((i) => i.id === "cutover");
  emitEvent(dir, "go-live", { ready, failing: rec.failing });
  const before = items.filter((i) => i.id !== "cutover");
  if (!before.length) return end("inconclusive", "readiness judged no item");
  if (before.some((i) => i.status === "fail"))
    return end("not-ready", `failing: ${rec.failing.join(", ")}`);
  if (before.some((i) => i.status !== "pass"))
    return end("inconclusive", `not judged: ${rec.unknown.join(", ")}`);

  // ---- the go-live PR, opened and never merged ------------------------------------------------------
  const repo = typeof state.target?.repo === "string" ? state.target.repo : null;
  if (!repo) return end("failed", "target.repo is not recorded");
  const asked = readQuestions(dir);
  const actions = actionsState(state, asked, repo);
  const branch = typeof state.target?.branch === "string" ? state.target.branch : MIGRATION_BRANCH;
  const gh = (...args: string[]) =>
    (deps.run ?? runProcess)(["gh", ...args], { cwd: join(dir, ".."), env: deps.env, signal });
  const def = await gh(
    "repo",
    "view",
    repo,
    "--json",
    "defaultBranchRef",
    "--jq",
    ".defaultBranchRef.name",
  );
  const base = def.out.trim();
  if (def.exit !== 0 || !base)
    return end("inconclusive", `the default branch of ${repo} cannot be read: ${tail(def)}`);
  // A repository only for the migration lands every merge on its default branch: there is nothing left to merge,
  // and the hand-over is about that branch's head.
  if (base !== branch) {
    const list = await gh(
      ...["pr", "list", "--repo", repo, "--head", branch, "--base", base],
      ...["--state", "all", "--json", "number,url,state"],
    );
    const prs = parseList(list.out);
    if (list.exit !== 0 || !prs)
      return end("inconclusive", `the PRs of ${branch} cannot be read: ${tail(list)}`);
    // A closed one is a person's no: it is not opened again behind their back.
    const had = prs.find((p) => p.state === "OPEN" || p.state === "MERGED");
    if (!had && prs.some((p) => p.state === "CLOSED"))
      return end(
        "failed",
        `the go-live PR from ${branch} was closed by a person: reopen it to go on`,
      );
    if (had) rec.pr = { number: had.number, url: had.url };
    else {
      const made = await gh(
        ...["pr", "create", "--repo", repo, "--base", base, "--head", branch],
        ...[
          "--title",
          "Go-live: the migrated site",
          "--body",
          body({ dir, perf, branch, base, actions }),
        ],
      );
      const url = made.out.trim().split("\n").at(-1) ?? "";
      const number = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
      if (made.exit !== 0 || !number)
        return end("inconclusive", `the go-live PR could not be opened: ${tail(made)}`);
      rec.pr = { number, url };
    }
  }

  // ---- what only a person does: one question each, parked once ------------------------------------
  const ask = ask_(state, repo, rec.pr, base, dir, actions);
  // The owner answered "keep on" at repo-setup (`target-repo.ts`) and Actions were never switched off: there is
  // nothing to turn back on, and asking would ask again what the owner already decided, on a false premise.
  for (const item of HAND_OVER.filter((i) => i !== "actions" || actions !== "on")) {
    const blocks = `go-live: ${item}`;
    let q = asked.filter((x) => x.blocks === blocks).at(-1);
    if (!q) {
      const p = parkQuestion(dir, {
        code: "go-live-item",
        cause: { step: item },
        ...{ kind: "hard-stop", phase: "go-live", question: ask[item], options: ["done", "stop"] },
        ...{ applied: "blocked", blocks },
      });
      if (!p.ok)
        return end("failed", `the question about ${item} could not be written: ${p.error}`);
      q = p.value;
    }
    rec.questions.push({
      item,
      id: q.id,
      ...(q.answer ? { answer: q.answer.trim().toLowerCase() } : {}),
    });
  }
  const stopped = rec.questions.find((q) => q.answer && q.answer !== "done");
  if (stopped)
    return end("failed", `${stopped.id} (${stopped.item}) was answered "${stopped.answer}"`);
  const open = rec.questions.filter((q) => !q.answer).map((q) => `${q.item} (${q.id})`);
  if (!ready)
    return end(
      "waiting",
      `ready, waiting for the cutover items${open.length ? ` and the owner: ${open.join(", ")}` : ""}`,
    );
  if (open.length) return end("waiting", `ready, waiting for the owner: ${open.join(", ")}`);
  return end(
    "done",
    `the gate passes with the cutover, ${rec.pr ? `PR #${rec.pr.number} is open` : `the site is on ${base}`}, and the owner did the hand-over`,
  );
}

/**
 * What the run knows about the target's Actions: `off` when repo-setup recorded `target.actions: "disabled"`, `on`
 * when the owner answered "keep on" there and nothing switched them off since, `unknown` otherwise (a state from
 * before the field, or written by hand). The PR body and the questions say exactly this: "off" stated on a repo the
 * owner kept on sends a person to turn back on what is running, and drops the checks the PR does have.
 */
type ActionsState = "off" | "on" | "unknown";
function actionsState(
  state: Json,
  asked: ReturnType<typeof readQuestions>,
  repo: string,
): ActionsState {
  if (state.target?.actions === "disabled") return "off";
  const ruling =
    asked
      .filter((q) => q.blocks === `repo-setup: disable-actions:${repo}` && q.status === "answered")
      .at(-1)
      ?.answer?.trim() ?? "";
  return /^keep\b/i.test(ruling) ? "on" : "unknown";
}

/** One question per item: what to do, and how to check it was done. */
function ask_(
  state: Json,
  repo: string,
  pr: { number: number; url: string } | undefined,
  base: string,
  dir: string,
  actions: ActionsState,
) {
  const prod = state.source?.prodUrl ?? "the production URL";
  const checks = {
    off: " (with Actions off it has none)",
    on: "",
    unknown: " (if Actions are off it has none)",
  }[actions];
  const premise =
    actions === "off"
      ? `GitHub Actions is off for ${repo} since repo-setup.`
      : `Whether GitHub Actions is on for ${repo} is not recorded: \`gh api repos/${repo}/actions/permissions --jq .enabled\` says. If it is off:`;
  return {
    deploy: `Deploy the go-live: ${pr ? `merge PR #${pr.number} (${pr.url}) into ${base} once its checks are green, if it has any${checks}` : `the migration is already on ${base}`}, and publish the site on its production host. Check: the deploy of ${base}'s head is "success" and serves the new site. The hub merges nothing. Answer "done" once it is live, or "stop".`,
    actions: `${premise} Turn it back on, or leave it off: some organizations run no CI there because it spends their quota, and then there is nothing to do. To turn it on, first make the scaffolded perf, playwright and react-doctor workflows opt-in or ${base}-only, then run \`gh api -X PUT repos/${repo}/actions/permissions -F enabled=true\`. Check: \`gh api repos/${repo}/actions/permissions --jq .enabled\` prints true. Answer "done" in both cases, or "stop".`,
    dns: `Point the domain of ${prod} at the new site. Check: \`curl -sI ${prod}\` answers from the new host, then record each cutover item with \`parity qa checklist record\` until \`parity readiness --cutover --dir ${dir}\` exits 0. Answer "done", or "stop".`,
  } satisfies Record<HandOver, string>;
}

function body(x: {
  dir: string;
  perf: PerfOptRecord;
  branch: string;
  base: string;
  actions: ActionsState;
}): string {
  const perf = x.perf.pr
    ? `PR #${x.perf.pr}: ${x.perf.status} (${x.perf.reason})${x.perf.kept ? "" : ". Not an improvement: do not merge it"}`
    : `${x.perf.status} (${x.perf.reason})`;
  return [
    `Moves the migrated site from \`${x.branch}\` to \`${x.base}\`. \`parity readiness\` passes every item but the cutover, which can only be verified while the site switches over.`,
    "",
    `- Perf optimization: ${perf}.`,
    {
      off: "- Before merging: Actions are off on this repository since repo-setup; the questions parked for the deploy, Actions and DNS say what to do and how to check it.",
      on: "- Before merging: Actions are on: the owner chose to keep them on at repo-setup, so this PR's checks run. The questions parked for the deploy and DNS say what to do and how to check it.",
      unknown:
        "- Before merging: whether Actions are on is not recorded for this repository (Settings > Actions says); the questions parked for the deploy, Actions and DNS say what to do and how to check it.",
    }[x.actions],
    "",
    "The hub opened this PR and never merges it.",
  ].join("\n");
}

const tail = (r: { out: string; err?: string }) => `${r.out}\n${r.err ?? ""}`.trim().slice(-300);
function parse(out: string): Json | null {
  try {
    return JSON.parse(out.slice(out.indexOf("{"), out.lastIndexOf("}") + 1));
  } catch {
    return null;
  }
}
function parseList(out: string): Array<{ number: number; url: string; state: string }> | null {
  try {
    const v = JSON.parse(out);
    return Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}
