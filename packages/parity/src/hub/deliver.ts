/**
 * DELIVER: the task's commits on the remote, and for a fixer the pull request (#1225). It runs in the hub's process (or
 * the worker's), outside the agent's shell and with the GitHub credential, on a repository that agent can write. So no
 * git command that could run something is given that repository's settings: the commits are read through a bare
 * repository made here for the one call, whose settings are ours, which borrows the agent's objects (`alternates`).
 * A filter, a hook, a credential helper, an ssh command or an `insteadOf` set in the agent's repository is then not
 * refused, it is never read, and nothing can change between a check and the push.
 *
 * It does not commit. Committing runs the target's own pre-commit hook, which is the agent's to run and to pass, and
 * moves a branch in the agent's repository, which git does under that repository's settings. That half stays in the
 * agent's shell, where `parity preview up` needs the commit anyway.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readJson } from "./data.ts";
import {
  KEEP_OUT,
  type RepoFacts,
  git,
  isBoxFile,
  remoteDefault,
  remoteToolsEnv,
  targetBranch,
} from "./dispatch-git.ts";
import { gitChildEnv, inGitScope } from "./org-git.ts";
import { repoSlug } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

export interface Delivery {
  root: string;
  /** Of the worktree, and its clone's objects: read before the agent starts, so its `.git` file is not asked again. */
  gitDir: string;
  objects: string;
  branch: string;
  base: string;
  url: string;
  /** `owner/name`. Absent = push only: the hub opens the batch's pull request itself. */
  pr?: string;
}

/**
 * Where this dispatch may deliver, or why it cannot. Asked before the agent starts. The address is built from the
 * migration's own `target.repo`, and the clone's `origin` only has to agree with it: a worktree outlives its agent, and
 * an earlier one could have changed that setting.
 */
export async function deliveryOf(
  dir: string,
  repo: RepoFacts,
  o: { pr: boolean; orgTools: boolean },
): Promise<Delivery | { off: string }> {
  const { root, branch } = repo;
  if (!branch || !repo.pushTo.includes("origin"))
    return { off: "this task has no branch it may push" };
  const origin = (await git(root, ["remote", "get-url", "--push", "origin"])).out;
  const slug = repoSlug(
    readJson<{ target?: { repo?: unknown } }>(join(dir, "migration.json"))?.target?.repo,
  );
  // A joined computer's `origin` is a folder of the task, and a push there runs that repository's own hooks.
  if (!slug || repoSlug(origin)?.toLowerCase() !== slug.toLowerCase())
    return { off: "here the branch is not pushed to the migration's repository on GitHub" };
  // The organization's login or none: without its scope, git and gh would fall back to the machine's.
  if (o.orgTools && !inGitScope()) return { off: "the organization's GitHub login is not here" };
  const at = await git(root, [
    "rev-parse",
    "--path-format=absolute",
    "--absolute-git-dir",
    "--git-common-dir",
  ]);
  const [gitDir, common] = at.out.split("\n");
  const base = targetBranch(dir) ?? (await remoteDefault(root, "origin"));
  if (!at.ok || !gitDir || !common || !base) return { off: "the repository could not be read" };
  return {
    ...{ root, gitDir, objects: realpathSync(join(common, "objects")), branch, base },
    url: /^git@/.test(origin) ? `git@github.com:${slug}.git` : `https://github.com/${slug}.git`,
    ...(o.pr ? { pr: slug } : {}),
  };
}

export class NotDelivered extends Error {}
const no = (why: string): never => {
  throw new NotDelivered(why);
};
const some = (files: string[]) =>
  `${files.slice(0, 20).join(", ")}${files.length > 20 ? ` and ${files.length - 20} more` : ""}`;
const list = (z: string) => [...new Set(z.split("\0").filter(Boolean))];

/** What was delivered, in words. Throws `NotDelivered` with the reason. */
export async function deliver(
  d: Delivery,
  say: { title?: string; body?: string },
  signal: AbortSignal,
  run: typeof runProcess = runProcess,
): Promise<string> {
  // `repoFacts` already refused these (`pushTo` is empty for them). Said again where the push is.
  if ([d.base, "main", "master"].includes(d.branch)) no(`${d.branch} is not a task's branch`);
  const own = (...args: string[]) => git(d.root, [`--git-dir=${d.gitDir}`, ...args]);
  const on = (await own("symbolic-ref", "-q", "HEAD")).out;
  if (on !== `refs/heads/${d.branch}`)
    no(`the worktree is on ${on || "no branch"}, and this task's branch is ${d.branch}`);
  const sha = (await own("rev-parse", "-q", "--verify", `refs/heads/${d.branch}`)).out;
  if (!/^[0-9a-f]{40,64}$/.test(sha)) no(`${d.branch} has no commit`);

  const bare = mkdtempSync(join(tmpdir(), "parity-deliver-"));
  try {
    const must = async (args: string[], timeout?: number) => {
      const r = await git(bare, args, timeout);
      return r.ok ? r.out : no(`git ${args[0]}: ${r.err.slice(-500)}`);
    };
    await must(["init", "-q", "--bare", "--template="]);
    mkdirSync(join(bare, "objects", "info"), { recursive: true });
    writeFileSync(join(bare, "objects", "info", "alternates"), `${d.objects}\n`);
    await must(["remote", "add", "origin", d.url]);

    const tree = async (...paths: string[]) => {
      const args = ["-z", "--no-renames", "--ignore-submodules=all", "--untracked-files=all"];
      const r = await git(
        d.root,
        [`--git-dir=${bare}`, `--work-tree=${d.root}`, "status", "--porcelain", ...args].concat(
          "--",
          ...paths,
        ),
        60_000,
      );
      if (!r.ok) no(`git status: ${r.err.slice(-500)}`);
      // `git()` trims the output, and a status line can begin with a space.
      return list(r.out)
        .map((l) => l.replace(/^(.. |. )/, ""))
        .filter((f) => !isBoxFile(d.root, f));
    };
    const kept = KEEP_OUT.map((g) => `:(glob)${g}`);
    const keepOut = (files: string[]) =>
      files.length &&
      no(
        `${some(files)}: a secret by its name, or the hub's own folder, and never delivered. Take it out of the worktree and out of every commit of this branch`,
      );
    // The worktree is compared with this commit, so both of what `status` compares it with are this commit.
    await must(["update-ref", "--no-deref", "HEAD", sha]);
    await must([`--work-tree=${d.root}`, "read-tree", sha], 60_000);
    keepOut(await tree(...kept.filter((g) => !g.endsWith(".parity"))));
    const dirty = await tree(".", ":(exclude).parity");
    if (dirty.length)
      no(
        `not committed: ${some(dirty)}. Commit what belongs to this task, remove the rest, and call again`,
      );

    await must(
      [
        ...["fetch", "-q", "--no-tags", "--no-auto-maintenance"],
        ...["origin", `+refs/heads/${d.base}:refs/base`],
      ],
      120_000,
    );
    const plain = ["--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv"];
    // Each commit, not only the sum: one that adds a secret and another that takes it out still publish it.
    const log = ["log", "--format=", "--no-show-signature", ...plain, `refs/base..${sha}`, "--"];
    const diff = ["diff", ...plain, `refs/base...${sha}`, "--"];
    keepOut([
      ...new Set([...list(await must([...log, ...kept])), ...list(await must([...diff, ...kept]))]),
    ]);
    const changed = list(await must(diff));
    if (!changed.length) no(`${d.branch} changes nothing against ${d.base}`);

    signal.throwIfAborted();
    await must(
      [
        ...["push", "--no-verify", "--no-signed", "--no-follow-tags", "--recurse-submodules=no"],
        ...["origin", `${sha}:refs/heads/${d.branch}`],
      ],
      120_000,
    );
    const head = `delivered: ${d.branch} at ${sha.slice(0, 8)}, ${changed.length} file(s) against ${d.base}: ${some(changed)}`;
    if (!d.pr) return `${head}\nThe hub opens the pull request of the whole batch: open none.`;

    const env = remoteToolsEnv(gitChildEnv(process.env));
    const gh = async (args: string[]) => {
      const argv = ["gh", "pr", ...args, "--repo", d.pr as string];
      const r = await run(argv, { cwd: bare, env, signal, timeoutMs: 60_000 });
      return r.exit === 0
        ? r.out.trim()
        : no(
            `${d.branch} is pushed at ${sha.slice(0, 8)}, but \`gh pr ${args[0]}\` failed: ${(r.err || r.out).trim().slice(-500)}`,
          );
    };
    const open = JSON.parse(
      await gh([
        ...["list", "--head", d.branch, "--state", "open"],
        ...["--json", "url,isCrossRepository"],
      ]),
    ) as Array<{ url: string; isCrossRepository: boolean }>;
    // A fork's branch can have the same name.
    const had = open.find((p) => !p.isCrossRepository);
    if (had) return `${head}\npull request (already open, now at this commit): ${had.url}`;
    const body = join(bare, "body.md");
    writeFileSync(body, say.body ?? "");
    const url = await gh([
      ...["create", "--head", d.branch, "--base", d.base],
      ...[`--title=${say.title ?? d.branch}`, "--body-file", body],
    ]);
    return `${head}\npull request: ${url}`;
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
}
