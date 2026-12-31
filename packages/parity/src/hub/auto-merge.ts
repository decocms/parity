/**
 * The one merge the hub makes by itself (#1078, gap 7). Every step that ends in a PR (a page loop's card, porting's
 * batch, the steps on the migration branch: bootstrap, workflows, transpile, scaffold) asks this, and only this; an
 * agent never merges (`dispatch-policy.ts`, `merge: never`).
 *
 * What holds:
 *   - Only a contract that says so: `autonomy.contract.merge` is `{ by: "hub", repo, base }`, written at its one
 *     confirmation. A contract confirmed before the setting existed has no such key, and a person merges, as before.
 *   - Where is the contract's, never read off the PR: the PR's repository and base must be exactly what it names.
 *   - An existing repository is merged into only on the migration's own branch: its default branch, and the branch
 *     production deploys from when one is recorded, are refused even when the contract names them. Only a repository
 *     the hub created (`target-repo-created`) or the person ticked as the migration's own (`migrationOnly`) may take
 *     a merge into its default branch. A guess from the repository's name or age is never that fact.
 *   - On what was judged: review, QA (or the deterministic check) and the build passed, all on one commit, and the
 *     PR's head is that commit when GitHub is read, right before the merge, which is pinned to it (the API's `sha`).
 *     A missing, inconclusive or older verdict is no pass.
 *   - CI: red or pending refuses. None at all is not green either: then the hub's own build (and gate) on that head
 *     are what it stood on, and the event says so.
 *   - Anything it cannot read is a refusal with its reason in one sentence, never a merge.
 */
import { emitEvent } from "../events.ts";
import { readEvents } from "./data.ts";
import { repoSlug } from "./target-repo.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** One judgement of a step, as its caller recorded it. `sha` = the commit it judged; absent = nobody knows. */
export interface Verdict {
  step: string;
  outcome: string;
  sha?: string;
  /** The run or dispatch it was: named in the merge's event. */
  id?: string;
}

/** What GitHub says about the PR, read right before the merge. */
export interface PrFacts {
  /** `owner/name` of the repository the PR merges into. */
  repo: string;
  base: string;
  head: string;
  state: "open" | "closed" | "merged";
  /** null = GitHub has not worked it out yet. */
  mergeable: boolean | null;
  /** That repository's default branch. */
  defaultBranch: string;
  checks: Array<{ name: string; state: "green" | "red" | "pending" }>;
}

export interface Merger {
  read(repo: string, pr: number): Promise<PrFacts>;
  /** Merges only if the head is still `sha`; throws otherwise, or on any refusal. */
  merge(repo: string, pr: number, sha: string): Promise<void>;
}

export type MergeResult =
  /** The contract leaves it to a person: the caller asks, as before. */
  | { status: "off"; reason: string }
  | { status: "refused"; reason: string }
  | { status: "merged"; repo: string; base: string; sha: string };

/** Each entry is a step and what may stand for it. Always required, whoever calls: a caller can only add. */
const FLOOR: string[][] = [["reviewer"], ["qa", "deterministic"], ["build"]];
const NAME: Record<string, string> = { reviewer: "review", qa: "QA", deterministic: "QA" };
const said = (step: string) => NAME[step] ?? step;

/** Where the contract lets the hub merge, or why it may not. Read from what was recorded, never from a PR. */
export function mergeScope(
  state: Json,
  events: Array<{ type: string; [k: string]: unknown }>,
): { off: string } | { refused: string } | { repo: string; base: string; migrationOnly: boolean } {
  const a = state.autonomy ?? {};
  const m = a.contract?.merge;
  if (!a.confirmedAt) return { off: "the run contract is not confirmed" };
  if (m === undefined)
    return { off: "the contract was confirmed before the hub could merge, so a person merges" };
  if (m?.by !== "hub") return { off: "the contract leaves merging to a person" };
  const repo = repoSlug(m.repo);
  if (!repo) return { refused: "the contract names no target repository to merge into" };
  if (typeof m.base !== "string" || !m.base)
    return { refused: "the contract names no base branch to merge into" };
  const migrationOnly =
    m.migrationOnly === true ||
    events.some(
      (e) =>
        e.type === "target-repo-created" && repoSlug(e.repo)?.toLowerCase() === repo.toLowerCase(),
    );
  if (!migrationOnly) {
    const t = state.target ?? {};
    if (m.base === t.defaultBranch)
      return {
        refused: `${m.base} is the default branch of ${repo}, a repository the migration did not create`,
      };
    if (m.base === t.productionBranch)
      return { refused: `${m.base} is the branch production deploys from` };
  }
  return { repo, base: m.base, migrationOnly };
}

/** The one commit every required verdict passed on, or why there is none. */
export function judgedHead(
  verdicts: Verdict[],
  extra: string[] = [],
): { sha: string; on: Verdict[] } | { refused: string } {
  const needs = [...FLOOR, ...extra.filter((s) => !FLOOR.flat().includes(s)).map((s) => [s])];
  const last = (step: string) => verdicts.filter((v) => v.step === step).at(-1);
  const on: Verdict[] = [];
  for (const need of needs) {
    const ok = need.map(last).find((v) => v?.outcome === "ok");
    if (ok) {
      on.push(ok);
      continue;
    }
    const seen = need.map(last).find(Boolean);
    return {
      refused: seen
        ? `the last ${said(seen.step)} verdict is ${seen.outcome}, not a pass`
        : `there is no ${said(need[0] as string)} verdict`,
    };
  }
  const blind = on.find((v) => !v.sha);
  if (blind) return { refused: `the ${said(blind.step)} verdict names no commit` };
  const shas = new Set(on.map((v) => v.sha));
  if (shas.size > 1)
    return {
      refused: `the verdicts judged different commits (${on.map((v) => `${said(v.step)} ${v.sha?.slice(0, 8)}`).join(", ")})`,
    };
  return { sha: on[0]?.sha as string, on };
}

/**
 * Merge `pr` of `prRepo` (the repository the caller knows it by) if everything above holds. Every outcome but
 * `off` is an event: `hub-merged` with what it stood on, or `merge-refused` with its reason.
 */
export async function hubMerge(
  o: {
    dir: string;
    state: Json;
    pr: number;
    /** The PR's repository as the caller has it (a card's PR URL, else `target.repo`). */
    prRepo: string | null | undefined;
    verdicts: Verdict[];
    /** Steps the caller's own route held this PR to, beyond the floor. */
    extra?: string[];
    /** What is merged, for the event: "page /: C-1", "porting batch port-1". */
    what: string;
  },
  merger: Merger | undefined,
): Promise<MergeResult> {
  const scope = mergeScope(o.state, readEvents(o.dir));
  if ("off" in scope) return { status: "off", reason: scope.off };
  const refuse = (reason: string): MergeResult => {
    emitEvent(o.dir, "merge-refused", { pr: o.pr, what: o.what, reason });
    return { status: "refused", reason };
  };
  if ("refused" in scope) return refuse(scope.refused);
  const prRepo = repoSlug(o.prRepo);
  if (prRepo?.toLowerCase() !== scope.repo.toLowerCase())
    return refuse(`PR ${o.pr} is in ${prRepo ?? "an unknown repository"}, not in ${scope.repo}`);
  const judged = judgedHead(o.verdicts, o.extra);
  if ("refused" in judged) return refuse(judged.refused);
  if (!merger) return refuse("this process has no way to read GitHub");

  let pr: PrFacts;
  try {
    pr = await merger.read(scope.repo, o.pr);
  } catch (e) {
    return refuse(`PR ${o.pr} could not be read from GitHub: ${(e as Error).message}`);
  }
  // GitHub's names ignore case; anything else is another repository.
  if (pr.repo.toLowerCase() !== scope.repo.toLowerCase())
    return refuse(`PR ${o.pr} merges into ${pr.repo}, not ${scope.repo}`);
  if (pr.base !== scope.base) return refuse(`PR ${o.pr} merges into ${pr.base}, not ${scope.base}`);
  if (!scope.migrationOnly && pr.base === pr.defaultBranch)
    return refuse(
      `${pr.base} is the default branch of ${pr.repo}, a repository the migration did not create`,
    );
  if (pr.state !== "open") return refuse(`PR ${o.pr} is ${pr.state}`);
  if (pr.head !== judged.sha)
    return refuse(
      `PR ${o.pr}'s head is ${pr.head.slice(0, 8)}, not ${judged.sha.slice(0, 8)}, the commit that was judged`,
    );
  if (pr.mergeable === false) return refuse(`PR ${o.pr} conflicts with ${pr.base}`);
  if (pr.mergeable !== true)
    return refuse(`GitHub has not said whether PR ${o.pr} merges cleanly yet`);
  const red = pr.checks.filter((c) => c.state === "red").map((c) => c.name);
  if (red.length) return refuse(`checks failed on ${judged.sha.slice(0, 8)}: ${red.join(", ")}`);
  const pending = pr.checks.filter((c) => c.state === "pending").map((c) => c.name);
  if (pending.length)
    return refuse(`checks still run on ${judged.sha.slice(0, 8)}: ${pending.join(", ")}`);

  try {
    await merger.merge(scope.repo, o.pr, judged.sha);
  } catch (e) {
    return refuse(`GitHub refused the merge of PR ${o.pr}: ${(e as Error).message}`);
  }
  emitEvent(o.dir, "hub-merged", {
    ...{ pr: o.pr, repo: scope.repo, base: scope.base, sha: judged.sha, what: o.what },
    verdicts: judged.on.map((v) => ({ step: v.step, id: v.id })),
    // Zero checks is not green: what it stood on instead is the hub's own build on that head.
    ci: pr.checks.length
      ? `${pr.checks.length} green`
      : "none: the hub's own build on this head stood for it",
  });
  return { status: "merged", repo: scope.repo, base: scope.base, sha: judged.sha };
}

/** The real one, over `gh api`. `call` runs `gh <args>` and returns its stdout, or throws. */
export function ghMerger(call: (args: string[]) => Promise<string>): Merger {
  const json = async (path: string) => JSON.parse(await call(["api", path]));
  return {
    read: async (repo, n) => {
      const p = await json(`repos/${repo}/pulls/${n}`);
      // Without the default branch an existing repository's could pass for the migration's own.
      if (
        typeof p?.head?.sha !== "string" ||
        typeof p?.base?.ref !== "string" ||
        typeof p.base.repo?.full_name !== "string" ||
        typeof p.base.repo?.default_branch !== "string"
      )
        throw new Error("GitHub did not name the PR's head, base and repository");
      const sha = p.head.sha as string;
      const runs = (await json(`repos/${repo}/commits/${sha}/check-runs?per_page=100`))
        ?.check_runs as Json[];
      const status = (await json(`repos/${repo}/commits/${sha}/status`))?.statuses as Json[];
      if (!Array.isArray(runs) || !Array.isArray(status))
        throw new Error(`the checks of ${sha.slice(0, 8)} could not be read`);
      const checks: PrFacts["checks"] = [
        ...runs.map((r) => ({
          name: String(r.name),
          state:
            r.status !== "completed"
              ? ("pending" as const)
              : /^(success|neutral|skipped)$/.test(r.conclusion)
                ? ("green" as const)
                : ("red" as const),
        })),
        ...status.map((s) => ({
          name: String(s.context),
          state:
            s.state === "success"
              ? ("green" as const)
              : s.state === "pending"
                ? ("pending" as const)
                : ("red" as const),
        })),
      ];
      return {
        repo: p.base.repo.full_name,
        base: p.base.ref,
        head: sha,
        state: p.merged ? "merged" : p.state === "open" ? "open" : "closed",
        mergeable: typeof p.mergeable === "boolean" ? p.mergeable : null,
        defaultBranch: p.base.repo.default_branch,
        checks,
      };
    },
    merge: async (repo, n, sha) => {
      await call([
        ...["api", "-X", "PUT", `repos/${repo}/pulls/${n}/merge`],
        ...["-f", `sha=${sha}`, "-f", "merge_method=squash"],
      ]);
    },
  };
}
